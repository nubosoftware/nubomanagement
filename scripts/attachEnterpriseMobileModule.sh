#!/bin/bash

# The attach scripts need no npm packages, so nothing is installed before them: they add the mobile and
# enterprise modules to package.json, which then matches the committed package-lock.json (the image layout,
# /opt/nubomanagement). npm ci installs exactly that lockfile; only the native modules run their build.
if [ ! -d "./nubo-management-mobile" ]
then
    echo "Directory nubo-management-mobile does not exists. Clone from git project."
    git clone git@github.com:nubosoftware/nubo-management-mobile.git
fi
node ./nubo-management-mobile/scripts/attachToManagement.js
if [ ! -d "./nubo-management-enterprise" ]
then
    echo "Directory nubo-management-enterprise does not exists. Clone from git project."
    git clone git@github.com:nubosoftware/nubo-management-enterprise.git
fi
node ./nubo-management-enterprise/scripts/attachToManagement.js
npm ci --ignore-scripts && npm rebuild cpu-features dtrace-provider mtranskey ssh2 unix-dgram
