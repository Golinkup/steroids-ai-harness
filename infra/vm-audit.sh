#!/usr/bin/env bash
# Read-only security audit of ubuntu@84.12.94.204. No changes. (harness task queue-6)
# Run after host-key trust: node ~/steroids-ai-harness/vm.mjs run "bash -s" < infra/vm-audit.sh
echo "== os =="; grep -E '^(PRETTY_NAME|VERSION)=' /etc/os-release; uname -r
echo "== last logins =="; last -n 5 2>/dev/null; echo "== who =="; who
echo "== sshd effective =="; (sshd -T 2>/dev/null || sudo -n sshd -T 2>/dev/null) | grep -Ei '^(passwordauthentication|permitrootlogin|pubkeyauthentication|permitemptypasswords|kbdinteractiveauthentication|x11forwarding|allowtcpforwarding|maxauthtries|logingracetime|permituserenvironment) '
echo "== authorized_keys =="; f="$HOME/.ssh/authorized_keys"; if [ -f "$f" ]; then echo "key count: $(grep -c . "$f")"; ssh-keygen -lf "$f" 2>/dev/null; else echo none; fi
echo "== sudo -n -l =="; sudo -n -l 2>&1 | sed -n '1,15p'
echo "== listening ports =="; ss -tlnp 2>/dev/null | sed -n '1,30p' || netstat -tlnp 2>/dev/null | sed -n '1,30p'
echo "== firewall ufw =="; (ufw status verbose 2>&1 || sudo -n ufw status verbose 2>&1) | sed -n '1,20p'
echo "== firewall nft =="; (sudo -n nft list ruleset 2>/dev/null || nft list ruleset 2>/dev/null) | sed -n '1,40p'
echo "== fail2ban =="; systemctl is-active fail2ban 2>&1; (sudo -n fail2ban-client status 2>&1) | sed -n '1,10p'
echo "== unattended-upgrades =="; systemctl is-enabled unattended-upgrades 2>&1
echo "== upgradable pkg count =="; apt-get -s upgrade 2>/dev/null | grep -c '^Inst'
echo "== secret stores present? =="; for d in "$HOME/.aws" "$HOME/.config/gcloud" "$HOME/.kube" "$HOME/.docker"; do [ -e "$d" ] && echo "present: $d"; done; echo "(scan done)"