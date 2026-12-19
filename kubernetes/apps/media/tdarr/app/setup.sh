#!/bin/bash
set -euo pipefail

tdarr-cli server ready --nodes 1
plugin=Tdarr_Plugin_Local_AudioFallback
tdarr-cli plugin save "$plugin" "/script/$plugin.js" --yes
tdarr-cli plugin sync

# Never allow the default HEVC stack to touch a source, even on a partial setup.
for name in movies tv anime-movies anime; do
    folder=/media/library/$name
    if ! tdarr-cli library list | jq -e --arg name "$name" 'any(.[]; .name == $name)' >/dev/null; then
        tdarr-cli library create "$name" --folder "$folder" --processing off --watch off --scan-on-start off
    fi
    test "$(tdarr-cli library get "$name" folder -o human)" = "$folder"
    tdarr-cli library update "$name" --processing off --mode classic --output-folder off \
        --cache /media/tdarr/cache --containers mkv,mp4,mov,m4v --watch off
    tdarr-cli library set "$name" 'pluginIDs=[]' processHealthChecks=false processTranscodes=true \
        scannerThreadCount=1 scheduledScanFindNew=true scanOnStart=true holdNewFiles=true holdFor=3600 \
        exifToolScan=false mediaInfoScan=false
    tdarr-cli library plugin add "$name" "$plugin" --local
    tdarr-cli library schedule set "$name" 1-7
    tdarr-cli library get "$name" pluginIDs | jq -e --arg plugin "$plugin" \
        'length == 1 and .[0].id == $plugin and .[0].source == "Local" and .[0].checked'
done

tdarr-cli settings set autoPauseIfCacheFull=true autoPauseIfCacheFullThreshold=250 \
    autoUpdateServer=false autoUpdateNodes=false pluginAutoUpdate=false processPriority=low \
    jobHistorySizeLimitGB=1 backupLimit=5 runMkvpropedit=false ignoreSchedules=false autoAcceptTranscodes=true
for name in movies tv anime-movies anime; do
    tdarr-cli library update "$name" --processing on
    tdarr-cli library scan "$name"
done
