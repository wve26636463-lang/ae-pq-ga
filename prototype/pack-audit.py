"""Build a source and public evidence archive from an explicit allowlist."""
import hashlib
from pathlib import Path
import sys
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
prototype = root / "prototype"
names = (
    "AUDIT-HANDOFF.md", "REPRODUCE.md", "LmsSpendGA.aes", "LmsSpendGA.aeb", "LmsSpendGA.aci.json",
    "wallet.cjs", "live.cjs", "testwallet.py", "leaf_authority.py", "portable_backup.py",
    "check-recovery.py", "expiry-trial.ps1", "recovery-trial.ps1", "submit-testnet.ps1", "pack-audit.py",
    "allocator-evidence.json", "recovery-evidence.json", "expiry-evidence.json", "rotation-retry-evidence.json",
    "V2-REPAIRS.md", "LmsSpendGA2.aes", "LmsSpendGA2.aeb", "LmsSpendGA2.aci.json",
    "attach-backup.cjs", "succession.py", "check-wallet.cjs", "verify-v2.cjs",
    "v2-testnet-evidence.json", "v2-confirmations.json",
)
files = [prototype / name for name in names]
files.extend(root / name for name in (".gitignore", "package.json", "package-lock.json", "LICENSE"))
destination = Path(sys.argv[1])
contents = [(file.relative_to(root).as_posix(),file.read_bytes()) for file in files]
checksums = "".join(f"{hashlib.sha256(content).hexdigest()}  {name}\n" for name,content in contents)
with ZipFile(destination,"x",compression=ZIP_DEFLATED) as bundle:
    for name,content in contents:
        bundle.writestr(name,content)
    bundle.writestr("SHA256SUMS.txt",checksums)
with ZipFile(destination) as bundle:
    assert bundle.testzip() is None
    assert set(bundle.namelist()) == {"SHA256SUMS.txt",*(name for name,_ in contents)}
    for name,content in contents:
        assert bundle.read(name)==content
print(f"Verified {len(contents)} allowlisted files and SHA256SUMS.txt in {destination}")
