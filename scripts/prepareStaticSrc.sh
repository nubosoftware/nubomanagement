#!/bin/sh

mkdir -p ./static-src
mkdir -p ./static
mkdir -p ./static-image

cd ./static-image

# prepare the admin module (nubo-admin and nubo-desktop-client commit package-lock.json: npm ci installs exactly
# that; vue-demi's postinstall selects its Vue 2 build, so it is the one install script run)
git clone https://github.com/nubosoftware/nubo-admin.git
cd ./nubo-admin
npm ci --ignore-scripts && npm rebuild vue-demi
cd ..

# prepare the desktop client module
git clone https://github.com/nubosoftware/nubo-desktop-client.git
cd ./nubo-desktop-client
npm ci --ignore-scripts && npm rebuild vue-demi
cd ..


