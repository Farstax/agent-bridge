"""Receipt/lock primitives for the existing rollout owner (no executable CLI).

Integration must supply the fixed trusted profile, already authorised target,
contained role inventory, verified backup manifest, service health, and actual
stage/activate/restore helpers. This module does not provide those authorities.
"""
from __future__ import annotations
import fcntl
import hashlib
import json
import os
import re
import stat
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

MAX_BYTES=16384
ROLES=frozenset(("interactive","discord","slack","shared","health"))
PHASES=("draining","contained","backed_up","switching","verifying","accepted")
SLOT_FIELDS={"databaseIndex","role"}
ROLE_FIELDS=SLOT_FIELDS|{"path","mode","databaseUid","databaseGid","parentDevice","parentInode","parentMode","parentUid","parentGid"}
FIELDS={"version","transactionId","phase","previousCommit","candidateCommit","artifactSha256","roles","precontainmentManifestSha256","backupManifestSha256","activeCommit","acceptedAt","outcome"}
class ReceiptError(RuntimeError): pass

def matches(value,pattern):
    return isinstance(value,str) and bool(re.fullmatch(pattern,value))
def public_slot(r):
    return {key:r[key] for key in ("databaseIndex","role")}
def valid_slot(r):
    return (isinstance(r,dict) and set(r)==SLOT_FIELDS and isinstance(r["role"],str) and r["role"] in ROLES
            and type(r["databaseIndex"]) is int and r["databaseIndex"]>=0)
def valid_role(r):
    return (isinstance(r,dict) and set(r)==ROLE_FIELDS and valid_slot(public_slot(r))
        and isinstance(r["path"],str) and os.path.isabs(r["path"]) and "\0" not in r["path"]
        and os.path.normpath(r["path"])==r["path"]
        and all(type(r[k]) is int and r[k]>=0 for k in ROLE_FIELDS-{"role","path"})
        and r["mode"]<=0o7777 and r["parentMode"]<=0o7777)
def validate_private(manifest,receipt):
    if (not isinstance(manifest,dict) or set(manifest)!={"version","transactionId","roles","units"}
        or type(manifest["version"]) is not int or manifest["version"]!=1
        or manifest["transactionId"]!=receipt["transactionId"]
        or not isinstance(manifest["roles"],list) or not all(valid_role(r) for r in manifest["roles"])
        or [public_slot(r) for r in manifest["roles"]]!=receipt["roles"]
        or len({r["path"] for r in manifest["roles"]})!=len(manifest["roles"])
        or not isinstance(manifest["units"],list) or not manifest["units"]
        or not all(matches(unit,r"[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service") for unit in manifest["units"])
        or len(set(manifest["units"]))!=len(manifest["units"])):
        raise ReceiptError("invalid private precontainment inventory")
    return manifest
def validate(r):
    if not isinstance(r,dict) or set(r)!=FIELDS or type(r["version"]) is not int or r["version"]!=1:
        raise ReceiptError("invalid receipt fields/version")
    if (r["phase"] not in PHASES or not matches(r["transactionId"],r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
        or not all(matches(r[k],r"[0-9a-f]{40}") for k in ("previousCommit","candidateCommit"))
        or not matches(r["artifactSha256"],r"[0-9a-f]{64}") or not isinstance(r["roles"],list)
        or not r["roles"] or not all(valid_slot(role) for role in r["roles"])
        or [role["databaseIndex"] for role in r["roles"]]!=list(range(len(r["roles"])))):
        raise ReceiptError("invalid receipt identity or roles")
    if not matches(r["precontainmentManifestSha256"],r"[0-9a-f]{64}"):
        raise ReceiptError("missing private precontainment digest")
    if r["phase"] in ("draining","contained") and r["backupManifestSha256"] is not None:
        raise ReceiptError("unexpected backup evidence")
    if r["phase"] in ("backed_up","switching","verifying") and not matches(r["backupManifestSha256"],r"[0-9a-f]{64}"):
        raise ReceiptError("missing backup evidence")
    if r["backupManifestSha256"] is not None and not matches(r["backupManifestSha256"],r"[0-9a-f]{64}"):
        raise ReceiptError("invalid backup digest")
    if r["phase"]=="accepted":
        if r["outcome"] not in ("deployed","rolled_back"):
            raise ReceiptError("invalid accepted outcome")
        expected=r["previousCommit"] if r["outcome"]=="rolled_back" else r["candidateCommit"]
        if r["activeCommit"]!=expected or not isinstance(r["acceptedAt"],str):
            raise ReceiptError("invalid active identity")
        try:
            if datetime.fromisoformat(r["acceptedAt"]).tzinfo is None: raise ValueError()
        except ValueError as exc:
            raise ReceiptError("invalid acceptance timestamp") from exc
        if r["outcome"]=="deployed" and not matches(r["backupManifestSha256"],r"[0-9a-f]{64}"):
            raise ReceiptError("missing accepted backup evidence")
    elif any(r[k] is not None for k in ("activeCommit","acceptedAt","outcome")):
        raise ReceiptError("nonterminal receipt claims acceptance")
    return r
def trusted(st,uid,kind):
    return kind(st.st_mode) and st.st_uid==uid and not (st.st_mode&0o022)
def fsync_directory(path):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try: os.fsync(fd)
    finally: os.close(fd)
def no_duplicate_keys(pairs):
    result={}
    for key,value in pairs:
        if key in result: raise ReceiptError("duplicate receipt key")
        result[key]=value
    return result

class ReceiptStore:
    def __init__(self,parent:Path,locks:tuple[Path,...]):
        self.parent=parent
        self.directory=parent/"rollout-transaction"
        self.path=self.directory/"receipt.json"
        self.private_directory=parent/"rollout-transaction-private"
        self.locks=locks
        self.uid=os.geteuid()
        self.fds=[]
    def __enter__(self):
        if not trusted(self.parent.lstat(),self.uid,stat.S_ISDIR):
            raise ReceiptError("unsafe receipt parent")
        if not self.locks or len(set(self.locks))!=len(self.locks):
            raise ReceiptError("invalid lock inventory")
        try:
            for lock in self.locks:
                fd=os.open(lock,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
                self.fds.append(fd)
                info=os.fstat(fd)
                if not trusted(info,self.uid,stat.S_ISREG) or info.st_nlink!=1:
                    raise ReceiptError("unsafe rollout lock")
                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BaseException:
            self.__exit__(); raise
        return self
    def __exit__(self,*_):
        for fd in reversed(self.fds): os.close(fd)
        self.fds=[]
    def _require_lock(self):
        if len(self.fds)!=len(self.locks): raise ReceiptError("rollout locks required")
        for lock,fd in zip(self.locks,self.fds):
            info=lock.lstat(); actual=os.fstat(fd)
            if (info.st_dev,info.st_ino)!=(actual.st_dev,actual.st_ino):
                raise ReceiptError("rollout lock inode changed")
    def read(self):
        self._require_lock()
        try: info=self.directory.lstat()
        except FileNotFoundError: return None
        if not trusted(info,self.uid,stat.S_ISDIR): raise ReceiptError("unsafe receipt directory")
        try:
            fd=os.open(self.path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
            with os.fdopen(fd,"rb") as handle:
                info=os.fstat(handle.fileno())
                if not trusted(info,self.uid,stat.S_ISREG) or info.st_nlink!=1 or not 0<info.st_size<=MAX_BYTES:
                    raise ReceiptError("unsafe receipt file")
                data=handle.read(MAX_BYTES+1)
                if len(data)!=info.st_size: raise ReceiptError("unstable receipt file")
            return validate(json.loads(data,object_pairs_hook=no_duplicate_keys))
        except (OSError,ValueError,TypeError) as exc:
            raise ReceiptError("unreadable receipt") from exc
    def _publish(self,r,first=False):
        self._require_lock()
        data=(json.dumps(validate(r),separators=(",",":"),sort_keys=True)+"\n").encode()
        if len(data)>MAX_BYTES: raise ReceiptError("receipt too large")
        directory=Path(tempfile.mkdtemp(prefix=".rollout-transaction-",dir=self.parent)) if first else self.directory
        fd,name=tempfile.mkstemp(prefix=".receipt-",dir=directory)
        temporary=Path(name)
        try:
            with os.fdopen(fd,"wb") as handle:
                handle.write(data);handle.flush()
                os.fchmod(handle.fileno(),0o644);os.fsync(handle.fileno())
            os.replace(temporary,directory/"receipt.json")
            if first: directory.chmod(0o755)
            fsync_directory(directory)
            if first:
                os.rename(directory,self.directory)
                fsync_directory(self.parent)
        finally:
            temporary.unlink(missing_ok=True)
        return r
    def _trusted_private_directory(self):
        info=self.private_directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=self.uid or stat.S_IMODE(info.st_mode)!=0o700:
            raise ReceiptError("unsafe private manifest directory")
    def _write_private(self,manifest):
        self._require_lock()
        try: self.private_directory.mkdir(mode=0o700)
        except FileExistsError: pass
        self._trusted_private_directory()
        data=(json.dumps(manifest,separators=(",",":"),sort_keys=True)+"\n").encode()
        if len(data)>MAX_BYTES: raise ReceiptError("private manifest too large")
        path=self.private_directory/(manifest["transactionId"]+".json")
        # Publish only an immutable, fully durable private inode before the
        # public receipt can reference it; never modify a manifest in place.
        fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
        with os.fdopen(fd,"wb") as handle:
            handle.write(data);handle.flush()
            os.fchmod(handle.fileno(),0o600);os.fsync(handle.fileno())
        fsync_directory(self.private_directory)
        fsync_directory(self.parent)
        return hashlib.sha256(data).hexdigest()
    def private_manifest(self):
        r=self.read()
        if not r or r["phase"]=="accepted":
            raise ReceiptError("no pending private recovery inventory")
        try:
            self._trusted_private_directory()
            path=self.private_directory/(r["transactionId"]+".json")
            fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
            with os.fdopen(fd,"rb") as handle:
                info=os.fstat(handle.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid!=self.uid or stat.S_IMODE(info.st_mode)!=0o600
                    or info.st_nlink!=1 or not 0<info.st_size<=MAX_BYTES):
                    raise ReceiptError("unsafe private manifest")
                data=handle.read(MAX_BYTES+1)
                if len(data)!=info.st_size or hashlib.sha256(data).hexdigest()!=r["precontainmentManifestSha256"]:
                    raise ReceiptError("private manifest digest mismatch")
            return validate_private(json.loads(data,object_pairs_hook=no_duplicate_keys),r)
        except (OSError,ValueError,TypeError) as exc:
            raise ReceiptError("unreadable private precontainment manifest") from exc
    def recovery(self):
        r=self.read()
        if not r or r["phase"]=="accepted": return None
        self.private_manifest()
        return "restore_backups" if r["phase"] in ("switching","verifying") else "restart_old"
    def require_no_pending(self):
        if self.recovery(): raise ReceiptError("interrupted rollout must recover before helper refresh")
    def begin(self,previous,candidate,artifact,roles,units):
        self.require_no_pending()
        old=self.read()
        if old and old["activeCommit"]!=previous: raise ReceiptError("previous commit mismatch")
        if previous==candidate: raise ReceiptError("same commit is a no-op")
        if not isinstance(roles,list) or not roles or not all(valid_role(r) for r in roles):
            raise ReceiptError("invalid private roles")
        transaction_id=str(uuid4())
        public={"version":1,"transactionId":transaction_id,"phase":"draining","previousCommit":previous,
                "candidateCommit":candidate,"artifactSha256":artifact,"roles":[public_slot(r) for r in roles],
                "precontainmentManifestSha256":"0"*64,"backupManifestSha256":None,
                "activeCommit":None,"acceptedAt":None,"outcome":None}
        validate(public)
        manifest=validate_private({"version":1,"transactionId":transaction_id,"roles":roles,"units":units},public)
        public["precontainmentManifestSha256"]=self._write_private(manifest)
        return self._publish(public,first=old is None)
    def advance(self,phase,manifest=None):
        r=self.read()
        if not r or phase not in PHASES[1:-1] or PHASES.index(phase)!=PHASES.index(r["phase"])+1:
            raise ReceiptError("invalid transition")
        if (phase=="backed_up")!=(manifest is not None): raise ReceiptError("unexpected backup manifest")
        self.private_manifest()
        return self._publish({**r,"phase":phase,"backupManifestSha256":manifest if manifest is not None else r["backupManifestSha256"]})
    def accept(self,active,rolled_back=False):
        r=self.read()
        if not r or r["phase"]=="accepted" or (not rolled_back and r["phase"]!="verifying"):
            raise ReceiptError("invalid acceptance")
        expected=r["previousCommit"] if rolled_back else r["candidateCommit"]
        if active!=expected: raise ReceiptError("active commit mismatch")
        self.private_manifest()
        return self._publish({**r,"phase":"accepted","activeCommit":active,"acceptedAt":datetime.now(timezone.utc).isoformat(),
                              "outcome":"rolled_back" if rolled_back else "deployed"})

def recover_parent_mode(parent:Path,role:dict):
    """Restore only the exact temporary disabled mode used by rollout-restore.py."""
    if not valid_role(role) or Path(role["path"]).parent!=parent: raise ReceiptError("invalid restore role")
    fd=os.open(parent,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        s=os.fstat(fd)
        if (s.st_dev,s.st_ino,s.st_uid,s.st_gid)!=(role["parentDevice"],role["parentInode"],role["parentUid"],role["parentGid"]):
            raise ReceiptError("restore parent identity changed")
        mode=stat.S_IMODE(s.st_mode);original=role["parentMode"]
        if mode==original: return
        if mode!=original&~0o222: raise ReceiptError("unexpected restore parent mode")
        os.fchmod(fd,original);os.fsync(fd)
    finally: os.close(fd)
