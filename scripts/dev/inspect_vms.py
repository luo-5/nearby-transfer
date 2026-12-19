import os
import paramiko


def _require_env(name):
    value = os.environ.get(name, '').strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


vms = [
    ('Ubuntu', 'VM_UBUNTU', 'pwd; which node; node -v; which npm; npm -v; git --version; find ~ -maxdepth 3 -name "nearby-transfer*" -o -name "pr*" 2>/dev/null'),
    ('CentOS', 'VM_CENTOS', 'pwd; which node; node -v; which npm; npm -v; git --version; find ~ -maxdepth 3 -name "nearby-transfer*" -o -name "pr*" 2>/dev/null'),
    ('Windows VM', 'VM_WIN', 'cd & where node & node -v & where npm & npm -v & where git')
]

for name, prefix, cmd in vms:
    try:
        host = _require_env(f"{prefix}_HOST")
        user = _require_env(f"{prefix}_USER")
        pwd = _require_env(f"{prefix}_PASS")
        ssh = paramiko.SSHClient()
        ssh.load_system_host_keys()
        known_hosts = os.environ.get('VM_KNOWN_HOSTS')
        if known_hosts:
            ssh.load_host_keys(known_hosts)
        ssh.set_missing_host_key_policy(paramiko.RejectPolicy())
        ssh.connect(host, port=22, username=user, password=pwd, timeout=8)
        stdin, stdout, stderr = ssh.exec_command(cmd)
        out = stdout.read().decode('utf-8', errors='ignore').strip()
        err = stderr.read().decode('utf-8', errors='ignore').strip()
        print(f"=== {name} ({host}) ===\n{out}\n{err}\n")
        ssh.close()
    except Exception as e:
        print(f"[FAIL] {name}: {e}\n")
