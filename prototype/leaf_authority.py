"""An independent, durable allocator for the ae_uat LMS test wallet."""
import argparse
from contextlib import closing
import hmac
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import ssl
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def capabilities(secret, authority, owner, public_id):
    scope = (authority + "/" + owner + "/" + public_id).encode()
    return {role:hmac.digest(secret, b"AE-LMS/index/" + scope + b"/" + role.encode(), "sha256").hex()
            for role in ("status","spend","rotate")}


def verifier(token):
    return hashlib.sha256(token.encode()).hexdigest()


def remote(action, owner, public_id, floor=None, *, secret=None, target=None):
    endpoint = os.environ.get("AE_LEAF_URL", "")
    authority = os.environ.get("AE_LEAF_AUTHORITY", "")
    token_file = os.environ.get("AE_LEAF_TOKEN_FILE", "")
    parsed = urlsplit(endpoint)
    if not authority or ((not secret or action=="register") and not token_file) or not (
        parsed.scheme == "https" or
        (parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "::1", "localhost"))
    ):
        raise ValueError("Configure the independent LMS authority, token file and HTTPS endpoint (HTTP is loopback only).")
    body = dict(action=action, authority=authority, network="ae_uat", owner=owner, public_id=public_id)
    if target:
        body["target"]=target
    if floor is not None:
        body["floor"] = floor
    tokens = capabilities(secret, authority, owner, public_id) if secret else {}
    if action == "register" and tokens:
        body["permissions"] = {role:verifier(value) for role,value in tokens.items()}
    credential = tokens[action] if action in tokens else Path(token_file).read_text().strip()
    request = Request(endpoint.rstrip("/") + "/leaf", json.dumps(body).encode(), {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + credential,
    })
    # Each successful reservation response grants a fresh index. A lost response
    # burns the grant. No request identifier ever retrieves an index for re-signing.
    with build_opener(RejectRedirect()).open(request, timeout=12) as response:
        reply = json.load(response)
        if tokens and (reply.get("protocol") != 2 or reply.get("authority") != authority):
            raise ValueError("Expected a witnessed v2 grant")
        return reply["index"]


def witness_path():
    value = os.environ.get("AE_LEAF_WITNESS_DB")
    if not value:
        raise ValueError("Configure the independent AE_LEAF_WITNESS_DB volume")
    return Path(value).resolve()


def initialize(db_path, token_path):
    witness = witness_path()
    if witness.parent == db_path.resolve().parent:
        raise ValueError("Place the witness on independent storage")
    with witness.open("xb"):
        pass
    with db_path.open("xb"):
        pass
    token = secrets.token_urlsafe(32)
    with token_path.open("x", encoding="ascii") as file:
        file.write(token + "\n")
    instance = secrets.token_hex(16)
    writer = secrets.token_hex(32)
    with closing(sqlite3.connect(db_path)) as db, db:
        db.executescript("""
          CREATE TABLE identity (id TEXT PRIMARY KEY);
          CREATE TABLE leaves (network TEXT, owner TEXT, public_id TEXT, next INTEGER NOT NULL
            CHECK(next BETWEEN 0 AND 32), PRIMARY KEY (network, owner, public_id));
          CREATE UNIQUE INDEX single_scope ON leaves(public_id);
        """)
        db.execute("INSERT INTO identity VALUES (?)", (instance,))
        db.execute("CREATE TABLE writer(id TEXT NOT NULL)")
        db.execute("INSERT INTO writer VALUES (?)",(writer,))
    with closing(sqlite3.connect(witness)) as db, db:
        db.execute("CREATE TABLE identity(id TEXT PRIMARY KEY)")
        db.execute("INSERT INTO identity VALUES (?)", (instance,))
        db.execute("CREATE TABLE writer(id TEXT NOT NULL)")
        db.execute("INSERT INTO writer VALUES (?)",(writer,))
        db.execute("""CREATE TABLE grants(public_id TEXT PRIMARY KEY, owner TEXT NOT NULL,
                   permissions TEXT NOT NULL, next INTEGER NOT NULL CHECK(next BETWEEN 0 AND 32))""")
    print(instance)


def handler(db_path, token):
    witness = witness_path()
    with closing(sqlite3.connect(db_path.as_uri()+"?mode=ro",uri=True)) as primary:
        writer = primary.execute("SELECT id FROM writer").fetchone()
        if writer is None:
            raise ValueError("Missing primary writer identity")
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            bearer = self.headers.get("Authorization", "")
            if self.path != "/leaf" or not bearer.startswith("Bearer "):
                self.send_error(403)
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 2048:
                    raise ValueError()
                request = json.loads(self.rfile.read(size))
                scope = (request["network"], request["owner"], request["public_id"])
                action = request["action"]
                if scope[0] != "ae_uat" or not re.fullmatch(r"ak_[1-9A-HJ-NP-Za-km-z]{45,55}", scope[1]):
                    raise ValueError()
                if not re.fullmatch(r"[0-9a-f]{64}", scope[2]):
                    raise ValueError()
                with closing(sqlite3.connect(db_path.as_uri()+"?mode=rw", uri=True, timeout=10)) as db, db:
                    db.execute("BEGIN IMMEDIATE")
                    if request["authority"] != db.execute("SELECT id FROM identity").fetchone()[0]:
                        raise ValueError()
                    row = db.execute("SELECT next FROM leaves WHERE network=? AND owner=? AND public_id=?", scope).fetchone()
                    with closing(sqlite3.connect(witness.as_uri()+"?mode=rw", uri=True, timeout=10)) as w, w:
                        w.execute("PRAGMA synchronous=FULL")
                        w.execute("BEGIN IMMEDIATE")
                        if w.execute("SELECT id FROM identity").fetchone() != (request["authority"],):
                            raise ValueError("Wrong witness")
                        if w.execute("SELECT id FROM writer").fetchone()!=writer:
                            raise ValueError("Primary instance is fenced")
                        grant = w.execute("SELECT owner,permissions,next FROM grants WHERE public_id=?", (scope[2],)).fetchone()
                        if action == "register":
                            perms = request["permissions"]
                            floor = request["floor"]
                            if (not hmac.compare_digest(bearer[7:],token) or type(floor) is not int or
                                    not 0 <= floor <= 32 or set(perms) != {"status","spend","rotate"} or
                                    not all(re.fullmatch("[0-9a-f]{64}",v) for v in perms.values())):
                                raise ValueError("Invalid enrollment")
                            descriptor = json.dumps(perms,sort_keys=True)
                            if not grant:
                                if row:
                                    raise ValueError("Missing witness record")
                                w.execute("INSERT INTO grants VALUES (?,?,?,?)",(scope[2],scope[1],descriptor,floor))
                                grant = (scope[1],descriptor,floor)
                            elif grant[:2] != (scope[1],descriptor) or floor > grant[2]:
                                raise ValueError("Enrollment cannot change an existing grant")
                        elif not grant or grant[0] != scope[1] or not hmac.compare_digest(
                            json.loads(grant[1]).get(action,"!"), verifier(bearer[7:])
                        ):
                            self.send_error(403)
                            return
                        index = grant[2]
                        if row and row[0] > index:
                            raise ValueError("Witness behind primary")
                        next_index = index
                        if action in ("spend","rotate"):
                            if index >= (30 if action == "spend" else 31):
                                self.send_error(409)
                                return
                            if action=="rotate":
                                target=request["target"]
                                if not re.fullmatch("[a-f0-9]{96}",target):
                                    raise ValueError("Expected successor public key")
                                w.execute("CREATE TABLE IF NOT EXISTS successors(public_id TEXT PRIMARY KEY,target TEXT NOT NULL)")
                                w.execute("INSERT OR IGNORE INTO successors VALUES (?,?)",(scope[2],target))
                                if w.execute("SELECT target FROM successors WHERE public_id=?",(scope[2],)).fetchone()!=(target,):
                                    raise ValueError("Different normal successor already staged")
                            next_index += 1
                            w.execute("UPDATE grants SET next=? WHERE public_id=?", (next_index,scope[2]))
                    db.execute("""INSERT INTO leaves VALUES (?,?,?,?) ON CONFLICT(network,owner,public_id)
                               DO UPDATE SET next=excluded.next""", (*scope,next_index))
                result = json.dumps(dict(index=index,protocol=2,authority=request["authority"])).encode()
                self.send_response(200)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length", str(len(result)))
                self.end_headers()
                self.wfile.write(result)
            except (KeyError, ValueError, TypeError):
                self.send_error(400)
            except sqlite3.Error:
                self.send_error(503)
    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("init","serve","revoke","promote"))
    parser.add_argument("database", type=lambda p: Path(p).resolve())
    parser.add_argument("token_file", type=Path)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18764)
    parser.add_argument("--cert")
    parser.add_argument("--key")
    parser.add_argument("--public-id")
    args = parser.parse_args()
    if args.action == "init":
        initialize(args.database,args.token_file)
        return
    if args.action == "promote":
        writer=secrets.token_hex(32)
        with closing(sqlite3.connect(args.database.as_uri()+"?mode=rw",uri=True)) as p, p:
            p.execute("BEGIN IMMEDIATE")
            with closing(sqlite3.connect(witness_path().as_uri()+"?mode=rw",uri=True)) as w, w:
                w.execute("BEGIN IMMEDIATE")
                if w.execute("SELECT id FROM identity").fetchone()!=p.execute("SELECT id FROM identity").fetchone():
                    raise ValueError("Cannot promote a different authority")
                w.execute("UPDATE writer SET id=?",(writer,))
            p.execute("UPDATE writer SET id=?",(writer,))
        print("Previous writer fenced. Start the promoted instance.")
        return
    if args.action == "revoke":
        if not re.fullmatch("[a-f0-9]{64}",args.public_id or ""):
            parser.error("Expected the public root fingerprint")
        with closing(sqlite3.connect(witness_path().as_uri()+"?mode=rw",uri=True)) as w, w:
            row=w.execute("SELECT permissions FROM grants WHERE public_id=?",(args.public_id,)).fetchone()
            if not row:
                parser.error("Unknown root")
            permissions=json.loads(row[0])
            permissions.update(spend="",rotate="")
            w.execute("UPDATE grants SET permissions=? WHERE public_id=?",(json.dumps(permissions,sort_keys=True),args.public_id))
        print("Allocation revoked; recovery status remains readable.")
        return
    if not args.database.is_file() or not args.token_file.is_file():
        parser.error("Existing allocator database and token are required")
    if args.bind != "127.0.0.1" and not args.cert:
        parser.error("Listening outside loopback requires TLS")
    with ThreadingHTTPServer((args.bind,args.port),handler(args.database,args.token_file.read_text().strip())) as server:
        if args.cert:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(args.cert,args.key)
            server.socket = context.wrap_socket(server.socket,server_side=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
