"""Receipt/lock primitives for the existing rollout owner (no executable CLI).

Integration must supply the fixed trusted profile, already authorised target,
contained role inventory, verified backup manifest, service health, and actual
stage/activate/restore helpers. This module does not provide those authorities.
"""
from __future__ import annotations
import fcntl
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
ROLE_FIELDS={"databaseIndex","role","mode","parentDevice","parentInode","parentMode","parentUid","parentGid"}
FIELDS={"version","transactionId","phase","previousCommit","candidateCommit","artifactSha256","roles","backupManifestSha256","activeCommit","acceptedAt","outcome"}
class ReceiptError(RuntimeError): pass

def matches(value,pattern):
    return isinstance(value,str) and bool(re.fullmatch(pattern,value))
def valid_role(r):
    return (isinstance(r,dict) and set(r)==ROLE_FIELDS and isinstance(r["role"],str) and r["role"] in ROLES
        and all(type(r[k]) is int and r[k]>=0 for k in ROLE_FIELDS-{"role"})
        and r["mode"]<=0o7777 and r["parentMode"]<=0o7777)
def validate(r):
    if not isinstance(r,dict) or set(r)!=FIELDS or type(r["version"]) is not int or r["version"]!=1:
        raise ReceiptError("invalid receipt fields/version")
    if (r["phase"] not in PHASES or not matches(r["transactionId"],r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
        or not all(matches(r[k],r"[0-9a-f]{40}") for k in ("previousCommit","candidateCommit"))
        or not matches(r["artifactSha256"],r"[0-9a-f]{64}") or not isinstance(r["roles"],list)
        or not r["roles"] or not all(valid_role(role) for role in r["roles"])
        or [role["databaseIndex"] for role in r["roles"]]!=list(range(len(r["roles"])))):
        raise ReceiptError("invalid receipt identity or roles")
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
    def recovery(self):
        r=self.read()
        if not r or r["phase"]=="accepted": return None
        return "restore_backups" if r["phase"] in ("switching","verifying") else "restart_old"
    def require_no_pending(self):
        if self.recovery(): raise ReceiptError("interrupted rollout must recover before helper refresh")
    def begin(self,previous,candidate,artifact,roles):
        self.require_no_pending()
        old=self.read()
        if old and old["activeCommit"]!=previous: raise ReceiptError("previous commit mismatch")
        if previous==candidate: raise ReceiptError("same commit is a no-op")
        return self._publish({"version":1,"transactionId":str(uuid4()),"phase":"draining","previousCommit":previous,
            "candidateCommit":candidate,"artifactSha256":artifact,"roles":roles,"backupManifestSha256":None,
            "activeCommit":None,"acceptedAt":None,"outcome":None},first=old is None)
    def advance(self,phase,manifest=None):
        r=self.read()
        if not r or phase not in PHASES[1:-1] or PHASES.index(phase)!=PHASES.index(r["phase"])+1:
            raise ReceiptError("invalid transition")
        if (phase=="backed_up")!=(manifest is not None): raise ReceiptError("unexpected backup manifest")
        return self._publish({**r,"phase":phase,"backupManifestSha256":manifest if manifest is not None else r["backupManifestSha256"]})
    def accept(self,active,rolled_back=False):
        r=self.read()
        if not r or r["phase"]=="accepted" or (not rolled_back and r["phase"]!="verifying"):
            raise ReceiptError("invalid acceptance")
        expected=r["previousCommit"] if rolled_back else r["candidateCommit"]
        if active!=expected: raise ReceiptError("active commit mismatch")
        return self._publish({**r,"phase":"accepted","activeCommit":active,"acceptedAt":datetime.now(timezone.utc).isoformat(),
                              "outcome":"rolled_back" if rolled_back else "deployed"})

def recover_parent_mode(parent:Path,role:dict):
    """Restore only the exact temporary disabled mode used by rollout-restore.py."""
    if not valid_role(role): raise ReceiptError("invalid restore role")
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
