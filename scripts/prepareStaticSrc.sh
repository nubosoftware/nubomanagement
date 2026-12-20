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
# that. NUBO_PORTAL_REF: the nubo-portal branch or tag to build (Dockerfile-mobile ARG; default main).
# Management treats the portal as optional, so a failed clone or install at the default ref only warns and leaves no
# nubo-portal folder (the image is built without the portal); a ref set explicitly to another value fails the build.
PORTAL_REF="${NUBO_PORTAL_REF:-main}"
portal_failed() {
    rm -rf ./nubo-portal
    if [ "${PORTAL_REF}" != "main" ]; then
        echo "ERROR: nubo-portal ${PORTAL_REF}: $1" >&2
        exit 1
    fi
    echo "WARNING: nubo-portal ${PORTAL_REF}: $1; the image is built without the web portal (/html/portal/)" >&2
}
if git clone --depth 1 --branch "${PORTAL_REF}" https://github.com/nubosoftware/nubo-portal.git; then
    if (cd ./nubo-portal && npm ci --ignore-scripts); then
        echo "nubo-portal ${PORTAL_REF} prepared"
    else
        portal_failed "npm ci failed"
    fi
else
    portal_failed "git clone failed"
fi
