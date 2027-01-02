# Automatic deploy

After CI passes on `main`, the `deploy` job in `.github/workflows/ci.yml` connects to the server and runs `/root/deploy-makdive.sh`. It stays idle until these repository secrets exist (Settings, Secrets and variables, Actions):

| Secret | Value |
|---|---|
| `DEPLOY_HOST` | the server's address |
| `DEPLOY_KNOWN_HOSTS` | the server's host key line, from `ssh-keyscan -t ed25519 <address>` run on your own computer (pins the server so nobody can impersonate it) |
| `DEPLOY_SSH_KEY` | the PRIVATE half of a dedicated deploy key |

Use a dedicated key, not your personal one, and restrict it on the server so that it can run only the deploy script. In `/root/.ssh/authorized_keys` put one line:

    command="/root/deploy-makdive.sh",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA... makdive-deploy

A leaked key could then redeploy the current `main`, and nothing else. To revoke it, delete that line.
