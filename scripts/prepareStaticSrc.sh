#!/bin/sh

mkdir -p ./static-src
mkdir -p ./static
mkdir -p ./static-image

cd ./static-image

# prepare the admin module (nubo-admin and nubo-desktop-client commit package-lock.json: npm ci installs exactly
# that; vue-demi's postinstall selects its Vue build, so it is the one install script run).
# NUBO_ADMIN_REF: the nubo-admin branch or tag to build (Dockerfile-mobile ARG; default main)
git clone --depth 1 --branch "${NUBO_ADMIN_REF:-main}" https://github.com/nubosoftware/nubo-admin.git || exit 1
cd ./nubo-admin || exit 1
# a failed install must fail the image build: offline sites can never install the console's packages later
npm ci --ignore-scripts && npm rebuild vue-demi || exit 1
cd ..

# prepare the desktop client module
git clone https://github.com/nubosoftware/nubo-desktop-client.git
cd ./nubo-desktop-client
npm ci --ignore-scripts && npm rebuild vue-demi
cd ..

# prepare the web portal (SysAid 13793; served at /html/portal/). It commits package-lock.json: npm ci installs exactly
# that. NUBO_PORTAL_REF: the nubo-portal branch or tag to build (Dockerfile-mobile ARG; default main)
git clone --depth 1 --branch "${NUBO_PORTAL_REF:-main}" https://github.com/nubosoftware/nubo-portal.git || exit 1
cd ./nubo-portal || exit 1
npm ci --ignore-scripts || exit 1
cd ..
