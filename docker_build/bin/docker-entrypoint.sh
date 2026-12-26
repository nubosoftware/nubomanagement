#!/bin/bash

# entry point for nubo docker add all needed commands here
mkdir -p /opt/nubomanagement/docker_apps
LOGFILE="/opt/nubomanagement/docker_apps/docker-entrypoint.log"

echo "Starting entrypoint. cmd: $1" >> ${LOGFILE} 2>&1


# run upgrade script
if [ "$1" == "supervisord" ]; then
  cd /opt/nubomanagement
  echo "Copying static files" >> ${LOGFILE} 2>&1
  # copy static files. The admin tree is made exact (--delete): files an older image left in the host's
  # static-src (the Vue 2 admin's sources, its node_modules, old plugin copies) break the admin build.
  # src/plugins/ is kept: management manages the plugin copies there (it purges unbuilt and old ones itself).
  # Only its .ignore is copied: without it Tailwind skips the plugin pages and their spacing classes are missing.
  mkdir -p /opt/nubomanagement/static-src/nubo-admin
  rsync -a --delete --include '/src/plugins/.ignore' --exclude '/src/plugins/*' /opt/nubomanagement/static-image/nubo-admin/ /opt/nubomanagement/static-src/nubo-admin/ >> ${LOGFILE} 2>&1
  # the web portal (no plugins) is made exact too, so files of an older portal never reach its build
  if [ -d /opt/nubomanagement/static-image/nubo-portal ]; then
    mkdir -p /opt/nubomanagement/static-src/nubo-portal
    rsync -a --delete /opt/nubomanagement/static-image/nubo-portal/ /opt/nubomanagement/static-src/nubo-portal/ >> ${LOGFILE} 2>&1
  fi
  # the other static folders (desktop client) as before
  rsync -a --exclude '/nubo-admin/' --exclude '/nubo-portal/' /opt/nubomanagement/static-image/ /opt/nubomanagement/static-src/ >> ${LOGFILE} 2>&1

  echo "Running upgrade script" >> ${LOGFILE} 2>&1
  sudo node dist/upgrade.js >> ${LOGFILE} 2>&1
  if [ $? -eq 0 ]
  then
    echo "Successfully run update" >> ${LOGFILE} 2>&1
  else
    echo "Upgrade failed. Trying again in 20 seconds.." >> ${LOGFILE} 2>&1
    sleep 20
    sudo node dist/upgrade.js >> ${LOGFILE} 2>&1
  fi
  cd -
fi

echo "Running command: $@" >> ${LOGFILE} 2>&1
exec "$@"
