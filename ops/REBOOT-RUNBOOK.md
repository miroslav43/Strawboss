# Runbook de reboot al VM-ului (F60)

Scop: un reboot planificat (kernel, actualizări) fără surprize. La ultimul reboot necontrolat, un Caddy rămas
`enabled` pe gazdă a ocupat porturile 80/443 înaintea containerului nginx: nginx a ieșit cu codul 255, TOATE
site-urile au căzut, iar nortiauno.com a servit certificatul expirat al Caddy-ului.

**Fără `live-restore`.** `live-restore` ține containerele pornite cât timp dockerd e oprit, dar Docker îl
refuză/ignoră când Swarm e activ (`docker info`: `swarm=active`). Nu-l activa în `/etc/docker/daemon.json`
(acum conține doar `dns`); ar fi o falsă siguranță. La reboot, dockerd repornește containerele singur
(`restart: unless-stopped` pe nginx/certbot; Swarm reprogramează task-urile).

## Starea de la care se pornește (verificată pe 2026-12-09)

- `systemctl is-enabled caddy` = `disabled`, `is-active` = `inactive` (corect; verifică la fiecare reboot).
- `docker` și `containerd` sunt `enabled`.
- Swarm activ, un singur nod; stack `strawboss-app` (backend x2, admin, redis); nginx + certbot în Compose (proiect `strawboss`).
- Porturile 80/443 sunt ocupate de `docker-proxy`/iptables ale containerului nginx.

## Înainte (T-1 zi → T-10 min)

1. Alege o fereastră liniștită (flota de teren lucrează dimineața: după ~20:00 sau în weekend).
2. Verifică că monitorul rulează și că emailul de alertă ajunge: `./strawboss.sh monitor:test-alert`.
3. Verifică backup-ul proaspăt: `cat /srv/backups/.strawboss-backup.status` (`status=ok`, `ts` de azi). Rulează unul manual dacă nu:
   `sudo ./scripts/backup/strawboss-backup.sh`.
4. Confirmă că Caddy nu poate prelua porturile:
   ```bash
   systemctl is-enabled caddy      # trebuie `disabled` (sau `masked`)
   # dacă nu: sudo systemctl disable --now caddy      (și opțional: sudo systemctl mask caddy)
   ```
5. Notează starea de dinainte: `./strawboss.sh stack:status`, `docker ps --format '{{.Names}} {{.Status}}' | sort`,
   `docker service ls`.
6. Suprimă alertele pe durata ferestrei: `./strawboss.sh monitor:maintenance 45`.
7. Anunță utilizatorii (câteva minute fără API; telefoanele pun în coadă și sincronizează după).

## Reboot

```bash
sudo systemctl reboot
```

Nu opri manual containerele/stack-ul înainte (`strawboss.sh stop` șterge stack-ul `strawboss-app`: nu e nevoie).

## După (T+2 → T+10 min) — în ordine

1. **Edge întâi.** `docker ps --format '{{.Names}} {{.Status}}' | grep -E 'nginx|certbot'`
   - `strawboss-nginx-1` trebuie `Up`. Dacă lipsește sau a ieșit (255):
     ```bash
     ss -ltnp | grep -E ':(80|443)\b'          # cine ține porturile? (caddy / altceva)
     sudo systemctl disable --now caddy        # dacă apare caddy
     docker start strawboss-nginx-1
     ```
2. **Swarm.** `docker info --format '{{.Swarm.LocalNodeState}}'` = `active`; `docker service ls` — backend `2/2`, admin `1/1`, redis `1/1`
   (poate dura 1-2 min; healthcheck-ul are `start_period` 40 s / 60 s pentru Redis).
   Dacă un serviciu e blocat sub dorit: `docker service ps strawboss-app_<serviciu> --no-trunc`.
3. **Rețele.** nginx trebuie să fie atașat la overlay-ul `strawboss-net`:
   `docker inspect strawboss-nginx-1 --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}'`
   (trebuie `strawboss-net` și `strawboss_default`). Dacă lipsește `strawboss-net`: `docker network connect strawboss-net strawboss-nginx-1`
   (`./strawboss.sh prod` face asta singur, dar un reboot fără deploy nu).
4. **Aplicația.**
   ```bash
   curl -sS https://nortiauno.com/api/v1/health      # {"status":"ok",...}
   curl -sS -o /dev/null -w '%{http_code}\n' https://nortiauno.com/healthz
   ```
5. **Certificat.** `echo | openssl s_client -connect nortiauno.com:443 -servername nortiauno.com 2>/dev/null | openssl x509 -noout -issuer -enddate`
   — emitent Let's Encrypt, nu Caddy.
6. **Celelalte site-uri** (nu ale noastre, dar pe același nginx): administrativo.ro, solemtrix.ro/.eu etc. răspund.
7. **Redis.** `docker exec -it $(docker ps -q -f name=strawboss-app_redis) redis-cli`, apoi `AUTH <REDIS_PASSWORD din .env>` și `DBSIZE`
   (nenul) — cozile BullMQ se reîncarcă din `dump.rdb` (Redis salvează la oprirea gratioasă). Nu pune parola în linia de comandă.
8. **Jurnale.** `docker service logs --since 10m strawboss-app_strawboss-backend 2>&1 | grep -iE 'error|ECONNREFUSED|jwks' | head`
9. Reactivează alertele: `./strawboss.sh monitor:maintenance off`, apoi așteaptă 3 minute și `./strawboss.sh monitor:status` — totul `ok`.
10. **Flota.** În admin, după 5-10 minute telefoanele revin online (check-in); `Telefoane văzute` din rezumatul zilnic confirmă a doua zi.

## Dacă ceva nu merge

| Simptom | Cauză probabilă | Acțiune |
|---|---|---|
| Toate site-urile cad, certificat străin | Caddy a luat 80/443 | pașii de la „Edge întâi" |
| nginx `Restarting`/`Exited (1)` | config greșit în `nginx/conf.d` (bind-mount live) | `docker logs strawboss-nginx-1 --tail 30`; repară fișierul numit în eroare; `docker start strawboss-nginx-1` |
| `nginx: [emerg] host not found in upstream` | un `proxy_pass` fără variabilă către un serviciu încă pornit | așteaptă serviciul (sau pornește-l), apoi `docker start strawboss-nginx-1` |
| API 502/504, admin ok | backend încă nu e `healthy` | `docker service ps strawboss-app_strawboss-backend`; vezi healthcheck-ul `/api/v1/health/live` |
| Backend `unhealthy` după un deploy | healthcheck-ul cere `/api/v1/health/live` SAU `/api/v1/health` (ambele eșuează: procesul nu răspunde deloc) | `docker service ps strawboss-app_strawboss-backend --no-trunc`, `docker service logs`; `./strawboss.sh stack:rollback backend` dacă nu se repară |
| Doar unele site-uri externe nu răspund | stack-ul lor Swarm încă pornește | nu e al StrawBoss; așteaptă / verifică `docker service ls` |

## Exercițiu

Prima dată rulează runbook-ul într-o fereastră planificată, cu monitorul activ și cu cineva care observă dashboard-ul.
Notează duratele (nginx up, replici healthy, primul check-in al unui telefon) în `ops/` ca bază pentru următoarea dată.
