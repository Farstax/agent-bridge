import os, sqlite3, tempfile, unittest, signal, subprocess, multiprocessing as mp, hashlib, json, stat
from pathlib import Path
from unittest.mock import patch
import sys
SCRIPTS=Path(__file__).resolve().parents[1]/"scripts"
sys.path.insert(0,str(SCRIPTS))
from rollout_transaction import ReceiptStore, ReceiptError, recover_parent_mode

OLD="a"*40
NEW="b"*40
DIGEST="c"*64
HELPER=SCRIPTS/"rollout-restore.py"

def kill():
    os.kill(os.getpid(), signal.SIGKILL)

def role(db):
    p=db.parent.stat()
    return {"databaseIndex":0,"role":"interactive","path":str(db),"mode":stat.S_IMODE(db.stat().st_mode),
            "databaseUid":db.stat().st_uid,"databaseGid":db.stat().st_gid,"parentDevice":p.st_dev,"parentInode":p.st_ino,
            "parentMode":stat.S_IMODE(p.st_mode),"parentUid":p.st_uid,"parentGid":p.st_gid}

def make_db(p):
    d=sqlite3.connect(p)
    d.execute("PRAGMA journal_mode=WAL")
    d.execute("CREATE TABLE work(id INTEGER PRIMARY KEY, value TEXT)")
    d.execute("INSERT INTO work VALUES(1,'retained')")
    d.commit()
    return d

def crash_publish(root, lock, record, before):
    rename=os.rename
    def stop(*args,**kwargs):
        if before: kill()
        rename(*args,**kwargs)
        kill()
    with ReceiptStore(root,(lock,)) as s, patch("rollout_transaction.os.rename",stop):
        s.begin(OLD,NEW,DIGEST,[record],["agent-bridge-bot.service"])

def contend(root,lock,queue):
    try:
        with ReceiptStore(root,(lock,)): queue.put("opened")
    except BlockingIOError: queue.put("locked")

def crash_migrate(root,lock,db):
    with ReceiptStore(root,(lock,)) as s:
        s.advance("switching")  # before actual mutation
        with sqlite3.connect(db) as d:
            d.execute("ALTER TABLE work ADD COLUMN newer TEXT")
        kill()

def crash_accept(root,lock,commit):
    with ReceiptStore(root,(lock,)) as s:
        s.accept(commit,rolled_back=True)
        kill()

def writer_before_gate(db,entered,resume):
    d=sqlite3.connect(db)
    d.execute("BEGIN IMMEDIATE")
    # This transaction acquired admission before the gate was closed.
    d.execute("INSERT INTO work VALUES(2,'preclose accepted')")
    entered.set()
    if not resume.wait(5): raise RuntimeError("test barrier")
    d.commit();d.close()

class ReceiptTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(dir="/tmp")
        self.root=Path(self.tmp.name)
        self.lock=self.root/"rollout.lock"
        self.db=self.root/"dbdir"/"interactive.sqlite"
        self.db.parent.mkdir(mode=0o700)
        self.db.touch(mode=0o600)
    def tearDown(self): self.tmp.cleanup()
    def store(self): return ReceiptStore(self.root,(self.lock,))
    def begin(self,s): return s.begin(OLD,NEW,DIGEST,[role(self.db)],["agent-bridge-bot.service"])
    def test_first_publication_sigkill(self):
        for before in (True,False):
            p=mp.Process(target=crash_publish,args=(self.root,self.lock,role(self.db),before))
            p.start(); p.join(5); self.assertEqual(p.exitcode,-signal.SIGKILL)
            with self.store() as s:
                if before: self.assertIsNone(s.read())
                else: self.assertEqual(s.read()["phase"],"draining"); self.assertEqual(s.recovery(),"restart_old")
    def test_lock_contention_same_inode(self):
        with self.store() as s:
            inode=self.lock.stat().st_ino
            q=mp.Queue(); p=mp.Process(target=contend,args=(self.root,self.lock,q))
            p.start(); p.join(5); self.assertEqual(q.get(timeout=1),"locked")
        with self.store(): self.assertEqual(self.lock.stat().st_ino,inode)
    def test_gate_serialized_writer(self):
        d=make_db(self.db)
        with self.store() as s:
            self.begin(s)
            # SQLite acquires statement-level write lock before scalar predicate.
            def admit(x):
                if s.read()["phase"]!="accepted": raise sqlite3.IntegrityError("closed")
                return x
            d.create_function("admit",1,admit)
            with self.assertRaises(sqlite3.OperationalError): d.execute("INSERT INTO work VALUES(admit(2),'closed')")
            d.rollback()
            self.assertEqual(d.execute("SELECT count(*) FROM work").fetchone()[0],1)
        d.close()
    def test_preclose_sqlite_writer_is_observed_before_backup(self):
        d=make_db(self.db);d.close()
        entered=mp.Event();resume=mp.Event()
        p=mp.Process(target=writer_before_gate,args=(self.db,entered,resume))
        p.start();self.assertTrue(entered.wait(5))
        with self.store() as s:
            self.begin(s)
            d=sqlite3.connect(self.db,timeout=0)
            with self.assertRaisesRegex(sqlite3.OperationalError,"locked"):
                d.execute("BEGIN IMMEDIATE")
            self.assertEqual(s.read()["phase"],"draining")
            resume.set();p.join(5);self.assertEqual(p.exitcode,0)
            d.execute("BEGIN IMMEDIATE")
            self.assertEqual(d.execute("SELECT value FROM work WHERE id=2").fetchone()[0],"preclose accepted")
            d.rollback();d.close()
    def test_restore_parent_identity_and_mode_refuse(self):
        r=role(self.db)
        self.db.parent.chmod(0o400)
        with self.assertRaises(ReceiptError): recover_parent_mode(self.db.parent,r)
        self.db.parent.chmod(0o700)
        with self.assertRaises(ReceiptError): recover_parent_mode(self.db.parent,{**r,"parentInode":r["parentInode"]+1})
    def test_malformed_evidence_closed(self):
        with self.store() as s:
            with self.assertRaises(ReceiptError): s.begin(OLD,NEW,DIGEST,[{**role(self.db),"role":"../secret"}],["agent-bridge-bot.service"])
            self.begin(s)
            with self.assertRaises(ReceiptError): s.require_no_pending()
            s.path.write_bytes(b"x"*17000)
            with self.assertRaises(ReceiptError): s.read()
    def test_first_directory_without_receipt_refuses(self):
        (self.root/"rollout-transaction").mkdir()
        with self.store() as s:
            with self.assertRaises(ReceiptError): s.read()
            with self.assertRaises(ReceiptError): self.begin(s)
    def test_backup_migration_restore_and_accept(self):
        d=make_db(self.db)
        with self.store() as s:
            record=self.begin(s); self.assertEqual(s.recovery(),"restart_old")
            s.advance("contained")
            backup=self.root/"backup"; b=sqlite3.connect(backup); d.backup(b); b.close()
            backup.chmod(0o600)
            sha=hashlib.sha256(backup.read_bytes()).hexdigest()
            # Backup captures a committed WAL-only row without checkpoint.
            self.assertTrue(Path(str(self.db)+"-wal").exists())
            self.assertEqual(sqlite3.connect(backup).execute("SELECT value FROM work").fetchone()[0],"retained")
            manifest=self.root/"backup-manifest.json"
            manifest.write_text(json.dumps({"role":"interactive","backupId":"backup","sha256":sha}))
            manifest_sha=hashlib.sha256(manifest.read_bytes()).hexdigest()
            s.advance("backed_up",manifest_sha)
            d.close()
        proc=mp.Process(target=crash_migrate,args=(self.root,self.lock,self.db))
        proc.start();proc.join(5);self.assertEqual(proc.exitcode,-signal.SIGKILL)
        with self.store() as s:
            self.assertEqual(s.recovery(),"restore_backups")
            with self.assertRaises(ReceiptError): s.require_no_pending()
            self.assertEqual(hashlib.sha256(manifest.read_bytes()).hexdigest(),s.read()["backupManifestSha256"])
            self.assertEqual(hashlib.sha256(backup.read_bytes()).hexdigest(),json.loads(manifest.read_text())["sha256"])
            r=role(self.db)
            args=["--source",str(self.db),"--backup",str(backup),"--uid","0","--gid","0","--mode","600","--size",str(backup.stat().st_size),"--sha256",sha,
                "--parent-device",str(r["parentDevice"]),"--parent-inode",str(r["parentInode"]),"--parent-uid","0","--parent-gid","0","--parent-mode",format(r["parentMode"],"o")]
            env={**os.environ,"AGENT_BRIDGE_RESTORE_TEST_MODE":"1"}
            # Exact existing restore helper, rootless namespace maps only our own IDs.
            trace="import sys,runpy,os,signal; sys.argv=sys.argv[1:]; p=sys.argv[0]; "+"""
def trace(frame,event,arg):
    if event=='line' and frame.f_code.co_filename==p and frame.f_code.co_name=='restore' and frame.f_locals.get('directory_mode_changed') is True:
        os.kill(os.getpid(),signal.SIGKILL)
    return trace
sys.settrace(trace);runpy.run_path(p,run_name='__main__')
"""
            p=subprocess.run(["unshare","-Ur","--","python3","-c",trace,str(HELPER),*args],env=env,capture_output=True)
            self.assertEqual(p.returncode,-signal.SIGKILL,p.stderr.decode())
            self.assertEqual(stat.S_IMODE(self.db.parent.stat().st_mode),r["parentMode"]&~0o222)
            recover_parent_mode(self.db.parent,r)
            self.assertEqual(stat.S_IMODE(self.db.parent.stat().st_mode),r["parentMode"])
            result=subprocess.run(["unshare","-Ur","--","python3",str(HELPER),*args],env=env,capture_output=True)
            self.assertEqual(result.returncode,0,result.stderr.decode())
            # Existing rollout-agent-bridge.sh:1468 removes stale candidate sidecars
            # only after all writers are contained and descriptor restore is verified.
            for suffix in ("-wal","-shm"):
                Path(str(self.db)+suffix).unlink(missing_ok=True)
            with sqlite3.connect(self.db) as restored:
                self.assertEqual(restored.execute("PRAGMA integrity_check").fetchone()[0],"ok")
                self.assertEqual([c[1] for c in restored.execute("PRAGMA table_info(work)")],["id","value"])
        accepted=mp.Process(target=crash_accept,args=(self.root,self.lock,OLD))
        accepted.start();accepted.join(5);self.assertEqual(accepted.exitcode,-signal.SIGKILL)
        with self.store() as s:
            self.assertIsNone(s.recovery()); s.require_no_pending()
        with sqlite3.connect(self.db) as d: d.execute("INSERT INTO work VALUES(2,'after accepted')")
        with self.store() as s:
            self.assertIsNone(s.recovery())
            s.require_no_pending()
        with sqlite3.connect(self.db) as d: self.assertEqual(d.execute("SELECT value FROM work WHERE id=2").fetchone()[0],"after accepted")
    def test_accept_only_after_verifying(self):
        with self.store() as s:
            self.begin(s)
            with self.assertRaises(ReceiptError): s.accept(NEW)
            s.advance("contained");s.advance("backed_up",DIGEST);s.advance("switching");s.advance("verifying")
            s.accept(NEW);self.assertEqual(s.read()["activeCommit"],NEW);self.assertIsNone(s.recovery())
            with self.assertRaises(ReceiptError): s.accept(OLD,rolled_back=True)
            with self.assertRaises(ReceiptError): s.begin(OLD,NEW,DIGEST,[role(self.db)],["agent-bridge-bot.service"])

if __name__=="__main__":
    unittest.main(verbosity=2)
