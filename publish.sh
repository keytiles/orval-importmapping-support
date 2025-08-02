#!/bin/bash

echo "Publishing lib..."

cd publish
#npm publish --tag buu
npm publish
cd ..

echo "done"
