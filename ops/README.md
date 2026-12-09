# ops/ — operarea VM-ului StrawBoss (monitorizare, backup, igienă)

Tot ce rulează PE VM, în afara aplicației: unități systemd, runbook-uri, note de securitate.
Scripturile sunt în `scripts/monitor/`, `scripts/backup/`, `scripts/ops/` și au wrappere în
`./strawboss.sh` (`ops:*`, `monitor:*`, `backup:*`).

| Ce | Unde | Finding |
|---|---|---|
| Monitor (1 min + zilnic 07:00) | `scripts/monitor/strawboss-monitor.sh`, `ops/systemd/strawboss-monitor*.{service,timer}` | F02 |
| Backup restic + test de restaurare | `scripts/backup/*.sh`, `ops/systemd/strawboss-backup.*`, `strawboss-restore-test.*` | F22 |
| Permisiuni secrete | `scripts/ops/harden-perms.sh` | F24 |
| Curățenie Docker | `scripts/ops/docker-cleanup.sh` | F128 |
| Reboot | `ops/REBOOT-RUNBOOK.md` | F60 |
| Izolare rețele, rotirea cheilor, riscuri deschise | `ops/SECURITY-NOTES.md` | F23, F24 |

Nimic de aici nu pornește singur: unitățile se instalează explicit (mai jos).

## 1. Monitorul (F02)

Ce verifică, la fiecare minut (`strawboss-monitor.sh minute`):

1. **Fiecare replică backend, din interior**: `docker exec` în containerul de task, cu un proces `node`
   care cere `GET /api/v1/health/live` și apoi `GET /api/v1/profile` cu un JWT ES256 FALS.
   Healthcheck-ul Swarm nu vede o replică blocată pe JWKS (incidentul din 12-07/12-08, ~20 h); sonda cu
   JWT fals da: trebuie 401 în sub 2 s, iar 503/timeout înseamnă JWKS blocat. `/health/live` lipsește
   până la deploy-ul pachetului B2: un 404 se tratează ca „imagine veche" și cade pe `/api/v1/health`
   (nu e alertă).
2. `https://nortiauno.com/api/v1/health` și `/healthz`, prin nginx (de pe VM).
3. **Rata de 5xx/504 pe `/api/v1/`** din logul nginx (`docker logs --since`), pe o fereastră glisantă de
   10 min: alertă la >= 3 răspunsuri 502/503/504 sau >= 5% 5xx din >= 20 de cereri.
4. Replicile din `docker service ls` (rulând < dorite) și existența containerului nginx.
5. Disc (`/` >= 90%) și memorie disponibilă (< 8%).

Zilnic, 07:00 ora României (`strawboss-monitor.sh daily`), toate read-only:

- SMS: rata de eșec pe `kind` în 24 h (>= 5 eșecuri și >= 30%) + SMS rămase `pending` > 2 h;
- curse aux în `loaded` de peste 7 zile;
- telefoane văzute în 24 h (alertă la 0 sau la o scădere de peste 40% față de ziua precedentă);
- cadența cozilor BullMQ: cheile `strawboss:jobs:last_ok:<coadă>` din Redis (le scrie pachetul B3;
  cât timp lipsesc, coada e doar menționată în rezumat, nu alertată) + `rdb_last_bgsave_status`;
- backup proaspăt (`/srv/backups/.strawboss-backup.status`) și certificatul TLS (< 14 zile = alertă);
- rezumat zilnic pe email, și când totul e OK (`MONITOR_DAILY_DIGEST=0` îl oprește). **Dacă rezumatul nu mai
  vine dimineața, monitorul sau VM-ul sunt căzute** — e singura detecție a căderii totale, pe care un monitor
  de pe aceeași mașină nu o poate face.

Baza de date se interoghează prin `psql` cu `DATABASE_URL` din `.env`, într-o tranzacție
`READ ONLY` cu `statement_timeout` 15 s. Redis: doar `MGET` și `INFO persistence` prin
`docker exec ... redis-cli` (parola trece prin `REDISCLI_AUTH`, nu prin argv). Nicio scriere.

Alertele conțin doar nume de verificări, contoare și durate — nicio dată personală.

### Instalare (pașii cu sudo îi rulezi tu)

```bash
# 1. În .env (vezi .env.example):  MONITOR_ALERT_TO=adresa@ta   (RESEND_API_KEY / RESEND_FROM există deja)
# 2. Probă: trebuie să-ți ajungă un email
./strawboss.sh monitor:test-alert
# 3. Probă uscată a verificărilor (tipărește alertele, nu trimite; atinge doar Docker + rețeaua locală)
./scripts/monitor/strawboss-monitor.sh minute --dry-run
# 4. Instalează timerele (cere sudo: copiază în /etc/systemd/system)
./strawboss.sh ops:install-timers monitor
systemctl list-timers 'strawboss-*'
journalctl -u strawboss-monitor.service -n 20 --no-pager
```

Utile: `./strawboss.sh monitor:status` (starea fiecărei verificări), `./strawboss.sh monitor:maintenance 90`
(suprimă alertele 90 min — la deploy/reboot; `off` le reactivează).

Cerințe pe VM: `docker` (utilizatorul din unitate e în grupul `docker`), `psql`, `curl`, `jq`, `openssl`.
Starea alertelor: `~/.local/state/strawboss-monitor/` (cooldown 120 min, mesaj „REZOLVAT" la revenire).

## 2. Backup (F22)

`restic` local în `/srv/backups/restic`, cifrat, zilnic la 03:30. Conține ce există DOAR pe discul VM-ului:
`uploads/`, `.env*`, fișierul service-account Firebase, `nginx/conf.d`, volumul `letsencrypt`, copia EXISTENTĂ
`dump.rdb` din volumul Redis (nu se trimite nicio comandă către Redis) și `debug.keystore` al aplicației mobile
(cheia de semnare a OTA: dacă se pierde, toată flota trebuie reinstalată manual).
Retenție: 7 zilnice / 4 săptămânale / 6 lunare; `restic check` duminica; test de restaurare lunar.
Baza de date NU e aici (backup-urile Supabase); imaginile Docker se reconstruiesc din git.

```bash
# Prima dată (sudo):
sudo apt-get update && sudo apt-get install -y restic
sudo install -d -m 0700 /root/.config/strawboss
sudo sh -c 'umask 077; openssl rand -base64 36 > /root/.config/strawboss/restic-password'
sudo chmod 0400 /root/.config/strawboss/restic-password
# În .env:  RESTIC_PASSWORD_FILE=/root/.config/strawboss/restic-password
# IMPORTANT: copiază parola ÎN AFARA VM-ului (manager de parole).
sudo ./scripts/backup/strawboss-backup.sh init
sudo ./scripts/backup/strawboss-backup.sh --dry-run     # ce s-ar salva
sudo ./scripts/backup/strawboss-backup.sh               # primul backup (poate dura)
sudo ./scripts/backup/strawboss-restore-test.sh         # dovedește că se poate restaura
./strawboss.sh ops:install-timers backup                # timerele (sudo)
```

**Limită asumată:** repo-ul e pe același disc cu datele. Nu supraviețuiește pierderii discului sau a VM-ului
(nici minerului care ar șterge ce găsește). Recomandare: snapshot-uri la furnizorul VM-ului și o copie a
repo-ului în afara VM-ului, dacă se poate.

## 3. Permisiuni (F24) și curățenie (F128)

```bash
./strawboss.sh ops:harden-perms            # dry-run: arată ce ar schimba
sudo ./scripts/ops/harden-perms.sh --apply # .env* -> 600 (fără ACL), service-account -> uid 100, 0400
./strawboss.sh ops:docker-cleanup          # dry-run
./strawboss.sh ops:docker-cleanup --apply  # containere Dead + imagini strawboss mai vechi de ultimele 3
```

`harden-perms.sh --apply` are efect la următorul `docker stack deploy` doar pentru `.env`; service-account-ul
e montat read-only, deci backend-ul îl citește imediat ca uid 100 (verificat: imaginea rulează ca `appuser`).
Modul `.htpasswd*` din `nginx/conf.d` NU se atinge: worker-ul nginx îl citește la fiecare cerere.
Citește `ops/SECURITY-NOTES.md` înainte: `chmod 600` pe `.env` NU oprește containerul `n8n`
(vezi acolo).

## 4. Deploy-ul aplicației (F21/F19)

`./strawboss.sh prod` refuză un tree git murdar (fișiere urmărite, plus fișiere noi din directoarele care intră în
imagini), cere ca `IMAGE_TAG` să fie git short-sha-ul (stack-ul nu mai are fallback `:latest`), verifică că arborele
nu s-a mișcat în timpul build-ului și mută `:latest` abia după ce rollout-ul a convergit. `--allow-dirty` e o ieșire
explicită: tag `<sha>-dirty-<timestamp>`, `:latest` neatins.

Migrații: `db:migrate` are acum ledger (`public.schema_migrations`). **Pe producție, o singură dată,
ÎNAINTE de primul `db:migrate`: `./strawboss.sh db:baseline 00101`**, apoi `./strawboss.sh db:verify`.
Fără baseline, runner-ul refuză să ruleze (ar reaplica de la 00001).

## 5. Testarea configurației nginx (fără reload)

`nginx/conf.d` e bind-mount LIVE în `strawboss-nginx-1`: un fișier modificat pe disc e deja în container, dar nginx
îl citește doar la `reload`/restart. Un fișier greșit rămas în `conf.d` face următorul restart al containerului să
cadă pentru TOATE site-urile — testează imediat după orice modificare:

```bash
docker exec strawboss-nginx-1 nginx -t          # testul pe configurația reală
docker exec strawboss-nginx-1 nginx -s reload   # doar dacă testul a trecut; NU `compose up` / restart
curl -sS -o /dev/null -w '%{http_code}\n' https://nortiauno.com/api/v1/health
```

Verificări după introducerea `00-default.conf` (serverul implicit): un host necunoscut trebuie să primească conexiune
închisă, iar vhost-urile existente să răspundă ca înainte:

```bash
curl -sS -m 5 -o /dev/null -w '%{http_code}\n' -H 'Host: necunoscut.example' http://127.0.0.1/   # 000 (444)
curl -sS -m 5 -o /dev/null -w '%{http_code}\n' --resolve nortiauno.com:443:127.0.0.1 https://nortiauno.com/api/v1/health
```

Dacă apare ceva neașteptat, revenirea se face pe AMBELE fișiere deodată (`10-nortiauno` folosește formatul `sb_main`
și zonele `sb_*` definite în `00-default.conf`; dacă scoți doar unul, `nginx -t` cade):

```bash
cd /srv/apps/Strawboss
git show ae1f8ae:nginx/conf.d/10-nortiauno.com.conf > nginx/conf.d/10-nortiauno.com.conf
mv nginx/conf.d/00-default.conf nginx/conf.d/00-default.conf.off     # extensia .off nu se încarcă
docker exec strawboss-nginx-1 nginx -t && docker exec strawboss-nginx-1 nginx -s reload
```
