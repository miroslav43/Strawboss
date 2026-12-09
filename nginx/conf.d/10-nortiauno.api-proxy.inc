# Antete + setări comune ale proxy-ului către backend / admin pentru nortiauno.com.
# Inclus din 10-nortiauno.com.conf, în fiecare `location` care face proxy.
#
# Extensia e `.inc` (NU `.conf`) ca nginx.conf-ul imaginii (`include conf.d/*.conf`) să nu-l
# încarce singur în contextul `http`, unde ar da eroare. `proxy_set_header` nu se moștenește
# dintr-un nivel în altul dacă `location`-ul își definește propriile — de aceea sunt aici,
# într-un singur loc, nu repetate (și uitate) în trei locuri.
#
# X-Real-IP = $remote_addr: valoarea NU poate fi falsificată de client. X-Forwarded-For
# adaugă $remote_addr la ce a trimis clientul, deci primul element e controlat de client:
# orice limitare pe IP din backend/admin trebuie să se bazeze pe X-Real-IP.
# X-Request-Id: id-ul generat de nginx (același cu `rid=` din jurnalul de acces) înlocuiește
# pe cel trimis de client; backend-ul îl scrie în jurnalul lui și îl returnează în răspuns.
proxy_http_version 1.1;
proxy_set_header   Host              $host;
proxy_set_header   X-Real-IP         $remote_addr;
proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
proxy_set_header   X-Forwarded-Proto $scheme;
proxy_set_header   X-Request-Id      $request_id;
