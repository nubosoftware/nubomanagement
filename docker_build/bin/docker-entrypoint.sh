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
  mkdir -p /opt/nubomanagement/static-src/nubo-admin
  rsync -a --delete --exclude '/src/plugins/' /opt/nubomanagement/static-image/nubo-admin/ /opt/nubomanagement/static-src/nubo-admin/ >> ${LOGFILE} 2>&1
  # the other static folders (desktop client) as before
  rsync -a --exclude '/nubo-admin/' /opt/nubomanagement/static-image/ /opt/nubomanagement/static-src/ >> ${LOGFILE} 2>&1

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
