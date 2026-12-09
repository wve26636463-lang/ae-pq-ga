"""Exercise the independent allocator with two disposable wallet copies."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading

from leaf_authority import handler, initialize, ThreadingHTTPServer
from portable_backup import address
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ROOT = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(prefix="allocator-test-") as tmp:
    base = Path(tmp)
    ledger = base / "remote-index.db"
    token = base / "credential"
    (base / "witness").mkdir()
    witness = base / "witness" / "ledger.db"
    os.environ["AE_LEAF_WITNESS_DB"] = str(witness)
    initialize(ledger,token)
    with closing(sqlite3.connect(ledger)) as db, db:
        identity = db.execute("SELECT id FROM identity").fetchone()[0]
    allocator = ThreadingHTTPServer(("127.0.0.1",0),handler(ledger,token.read_text().strip()))
    threading.Thread(target=allocator.serve_forever,daemon=True).start()
    config = dict(AE_LEAF_URL=f"http://127.0.0.1:{allocator.server_port}",AE_LEAF_AUTHORITY=identity,
                  AE_LEAF_TOKEN_FILE=str(token))
    wallet = base / "wallet"
    snapshot = base / "snapshot"

    def process(directory,*args,**overrides):
        env = {**os.environ,**config,**overrides,"AE_WALLET_DIR":str(directory)}
        return subprocess.run([sys.executable,str(ROOT/"testwallet.py"),*args],env=env,
                              capture_output=True,text=True,timeout=30)

    def run(directory,*args,**overrides):
        result = process(directory,*args,**overrides)
        assert result.returncode == 0, result.stderr
        return result.stdout

    def request_message(tag,payload):
        return (b"AE-LMS\x02"+bytes([tag])+b"\x00\x06ae_uat"+owner_raw+bytes(8)+
                (1).to_bytes(8,"big")+payload+(2000000).to_bytes(8,"big")).hex()

    def sign(directory,message,**options):
        return int.from_bytes(bytes.fromhex(run(directory,"spend","lms0",request_message(3,hashlib.sha256(message).digest()),**options))[:4],"big")

    seed = bytes.fromhex(run(wallet,"init","owner"))
    owner = address(seed)
    owner_raw=Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()
    run(wallet,"init","relay")
    config["AE_LEAF_OWNER"] = owner
    secret_dir = base / "secret-directory"
    secret_dir.mkdir()
    recovery_key = secret_dir / "recovery-key"
    recovery_key.write_bytes(os.urandom(32))
    wrong_key = secret_dir / "other-key"
    wrong_key.write_bytes(os.urandom(32))
    config["AE_WALLET_RECOVERY_KEY_FILE"] = str(recovery_key)
    attach_wallet=base/"attach-wallet"
    backup_dir=base/"initial-backup"
    backup_dir.mkdir()
    trial_env={**os.environ,**config,"AE_WALLET_DIR":str(attach_wallet),"AE_WALLET_BACKUP_DIR":str(backup_dir)}
    live=["node",str(ROOT/"live.cjs"),"init"]
    absent=subprocess.run(live,env={**trial_env,"AE_WALLET_RECOVERY_KEY_FILE":str(base/"absent")},
                          capture_output=True,timeout=35)
    assert absent.returncode and not (attach_wallet/"attach.json").exists() and not (attach_wallet/"fund.json").exists()
    subprocess.run(live,env=trial_env,capture_output=True,check=True,timeout=35)
    gate=["node",str(ROOT/"attach-backup.cjs"),str(attach_wallet/"attach.json")]
    subprocess.run(gate,env=trial_env,capture_output=True,check=True,timeout=25)
    (backup_dir/"lms0.ae-backup").rename(backup_dir/"saved")
    assert subprocess.run(gate,env=trial_env,capture_output=True,timeout=25).returncode
    public = json.loads(run(wallet,"new-v2","lms0"))
    public_id = hashlib.sha256(bytes.fromhex(public["ident"]+public["root"])).hexdigest()
    backup = base / "encrypted.ae-backup"
    assert json.loads(run(wallet,"portable-export","lms0",str(backup))) == {
        key:public[key] for key in ("ident","root")
    }
    shutil.copytree(wallet,snapshot)
    second = base / "second"
    shutil.copytree(snapshot,second)
    messages = [b"parallel A",b"parallel B"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        parallel = list(pool.map(lambda pair:sign(*pair),zip((wallet,second),messages)))
    assert set(parallel) == {0,1}, parallel
    stopped = process(wallet,"spend","lms0",request_message(3,bytes(32)),AE_WALLET_SIGN_STOP="after-reservation")
    assert stopped.returncode == 91 and not stopped.stdout
    unpublished = sign(wallet,b"signed, never broadcast")
    assert unpublished == 3
    restored = base / "restored"
    shutil.copytree(snapshot,restored)
    after_rollback = sign(restored,b"both wallet databases rolled back")
    assert after_rollback == 4
    recovered = base / "portable-restore"
    import_args = ("portable-import","lms0",str(backup),owner,public["ident"],public["root"])
    failed = process(recovered,*import_args,AE_WALLET_RECOVERY_KEY_FILE=str(wrong_key))
    assert failed.returncode != 0 and not failed.stdout
    failed = process(recovered,*import_args[:-1],"00"*32)
    assert failed.returncode != 0 and not failed.stdout
    with closing(sqlite3.connect(ledger)) as db, db:
        db.execute("UPDATE leaves SET next=0 WHERE public_id=?", (public_id,))
    run(recovered,*import_args)
    portable_leaf = sign(recovered,b"portable recovery after unbroadcast signatures")
    assert portable_leaf == 5
    blocked = process(restored,"spend","lms0","11",AE_LEAF_AUTHORITY="")
    assert blocked.returncode != 0 and not blocked.stdout
    rotate_message=request_message(2,bytes(48))
    first_target=run(restored,"rotate","lms0",rotate_message)
    assert int(first_target[:8],16)==6
    assert process(recovered,"rotate","lms0",request_message(2,bytes([1])*48)).returncode
    assert json.loads(run(wallet,"status","lms0"))["remaining"]==24
    with closing(sqlite3.connect(witness)) as db, db:
        db.execute("UPDATE grants SET next=30 WHERE public_id=?", (public_id,))
    rejected = process(restored,"spend","lms0",request_message(3,bytes(32)))
    assert rejected.returncode != 0 and not rejected.stdout
    rotation = run(restored,"rotate","lms0",request_message(2,bytes(48)))
    assert bytes.fromhex(rotation)[:4] == b"\x00\x00\x00\x1e"
    assert process(restored,"rotate","lms0",request_message(2,bytes(48))).returncode != 0
    proof0=json.loads(run(restored,"succession-proof","lms0","5000"))
    proof1=json.loads(run(recovered,"succession-proof","lms0","5001"))
    assert proof0["sig"] == proof1["sig"] and proof0["token"] != proof1["token"]
    assert proof0["sig"].startswith("0000001f")
    child=json.loads(run(recovered,"successor-key","lms1"))
    assert child["root"]==proof0["root"] and child["ident"]==proof0["ident"]
    # Verify the Merkle path independently, including ordering of siblings.
    for window, proof in [(5000,proof0),(5001,proof1)]:
        current=hashlib.sha256(b"\x00"+bytes.fromhex(proof["token"])).digest()
        siblings=bytes.fromhex(proof["path"])
        for i in range(16):
            sibling=siblings[32*i:32*i+32]
            pair=sibling+current if (window >> i)&1 else current+sibling
            current=hashlib.sha256(b"\x01"+pair).digest()
        assert current.hex()==proof["anchor"]
    signed_messages = [(i,bytes.fromhex(request_message(3,hashlib.sha256(m).digest())))
                       for i,m in [*zip(parallel,messages),(unpublished,b"signed, never broadcast"),
                                   (after_rollback,b"both wallet databases rolled back"),
                                   (portable_leaf,b"portable recovery after unbroadcast signatures")]]
    signed_messages.extend([(6,bytes.fromhex(rotate_message)),(30,bytes.fromhex(rotate_message))])
    assert len({index for index,_ in signed_messages}) == len(signed_messages)
    digests = {index:hashlib.sha256(message).hexdigest() for index,message in signed_messages}
    admin=[sys.executable,str(ROOT/"leaf_authority.py")]
    subprocess.run([*admin,"promote",str(ledger),str(token)],check=True,capture_output=True)
    assert process(restored,"status","lms0").returncode
    allocator.shutdown()
    allocator.server_close()
    allocator=ThreadingHTTPServer(("127.0.0.1",0),handler(ledger,token.read_text().strip()))
    threading.Thread(target=allocator.serve_forever,daemon=True).start()
    config["AE_LEAF_URL"]=f"http://127.0.0.1:{allocator.server_port}"
    assert json.loads(run(restored,"status","lms0"))["remaining"]==0
    child_id=hashlib.sha256(bytes.fromhex(child["ident"]+child["root"])).hexdigest()
    subprocess.run([*admin,"revoke",str(ledger),str(token),"--public-id",child_id],check=True,capture_output=True)
    child_msg=bytearray.fromhex(request_message(3,bytes(32)))
    child_msg[48:56]=(1).to_bytes(8,"big")
    assert process(recovered,"spend","lms1",child_msg.hex()).returncode
    assert json.loads(run(recovered,"status","lms1"))["remaining"]==31
    print(json.dumps(dict(public_id=public_id,concurrent=parallel,burned_on_exit=2,message_digests=digests,
                          unpublished=unpublished,after_snapshot_rollback=after_rollback,
                          portable_recovery=portable_leaf,bad_recovery_key="blocked",root_mismatch="blocked",
                          missing_authority="blocked",reserved_spend="blocked",rotation=30,
                          primary_rollback="witness preserved",succession_leaf=31,
                          first_backup_gate="passed",conflicting_normal_target="blocked",old_writer="fenced",
                          adjacent_windows="same certificate; distinct verified activation proofs")))
    allocator.shutdown()
    allocator.server_close()
