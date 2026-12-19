import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
sys.stdout.reconfigure(encoding='utf-8')
from vm_client import exec_cmd

print("[+] NOTE: This script configures firewall rules via sudo without hardcoding passwords or disabling firewalls.")
print("[+] Set VM_*_HOST / VM_*_USER / VM_*_PASS and VM_SUDO_PASS (optional) or configure passwordless sudo first.")

ports_rule = "sudo iptables -I INPUT -p tcp --dport 47700:47850 -j ACCEPT && sudo iptables -I INPUT -p udp --dport 47700:47850 -j ACCEPT"

if os.environ.get('VM_ENABLE_FIREWALL_CHANGES') != '1':
    print("[!] Refusing to alter host firewalls without VM_ENABLE_FIREWALL_CHANGES=1.")
    sys.exit(1)

for target in ('ubuntu', 'centos'):
    code, out, err = exec_cmd(target, ports_rule)
    print(f"[{target.upper()}] iptables code: {code} {err.strip()}")

# Allow only the test port range on Windows instead of disabling all firewall profiles.
w_cmd = 'powershell -Command "New-NetFirewallRule -DisplayName NearbyTransferTest -Direction Inbound -Protocol TCP -LocalPort 47700-47850 -Action Allow -ErrorAction SilentlyContinue"'
code, out, err = exec_cmd('winvm', w_cmd)
print(f"[WINVM] scoped firewall rule code: {code}, out: {out.strip()}")
