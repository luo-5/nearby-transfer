import sys
import os
import tarfile
import tempfile
import paramiko

import os
import sys

def _require_env(name):
    value = os.environ.get(name, '').strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value

VM_CONFIGS = {
    'ubuntu': {
        'host': os.environ.get('VM_UBUNTU_HOST', ''),
        'user': os.environ.get('VM_UBUNTU_USER', ''),
        'pass': os.environ.get('VM_UBUNTU_PASS', ''),
        'os': 'linux',
        'repo_dir': os.environ.get('VM_UBUNTU_REPO', '/home/user/nearby-transfer')
    },
    'centos': {
        'host': os.environ.get('VM_CENTOS_HOST', ''),
        'user': os.environ.get('VM_CENTOS_USER', ''),
        'pass': os.environ.get('VM_CENTOS_PASS', ''),
        'os': 'linux',
        'repo_dir': os.environ.get('VM_CENTOS_REPO', '/home/user/nearby-transfer')
    },
    'winvm': {
        'host': os.environ.get('VM_WIN_HOST', ''),
        'user': os.environ.get('VM_WIN_USER', ''),
        'pass': os.environ.get('VM_WIN_PASS', ''),
        'os': 'windows',
        'repo_dir': os.environ.get('VM_WIN_REPO', '')
    }
}

def get_client(vm_name):
    cfg = VM_CONFIGS[vm_name]
    prefix = f"VM_{'WIN' if vm_name == 'winvm' else vm_name.upper()}"
    host = cfg['host'] or _require_env(f"{prefix}_HOST")
    user = cfg['user'] or _require_env(f"{prefix}_USER")
    password = cfg['pass'] or _require_env(f"{prefix}_PASS")
    ssh = paramiko.SSHClient()
    ssh.load_system_host_keys()
    known_hosts = os.environ.get('VM_KNOWN_HOSTS')
    if known_hosts:
        ssh.load_host_keys(known_hosts)
    ssh.set_missing_host_key_policy(paramiko.RejectPolicy())
    ssh.connect(host, port=22, username=user, password=password, timeout=15, banner_timeout=30, auth_timeout=30)
    return ssh

def exec_cmd(vm_name, cmd, timeout=30):
    ssh = get_client(vm_name)
    try:
        stdin, stdout, stderr = ssh.exec_command(cmd, timeout=timeout)
        out = stdout.read().decode('utf-8', errors='replace')
        err = stderr.read().decode('utf-8', errors='replace')
        exit_code = stdout.channel.recv_exit_status()
        return exit_code, out, err
    finally:
        ssh.close()

if __name__ == '__main__':
    for vm in ['ubuntu', 'centos', 'winvm']:
        try:
            code, out, err = exec_cmd(vm, 'whoami')
            print(f"[{vm.upper()}] whoami -> {out.strip()} (code: {code})")
        except Exception as e:
            print(f"[{vm.upper()}] Error: {e}")
