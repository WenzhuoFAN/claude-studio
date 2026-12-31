set -x
mkdir -p shots; V=2.9.2; Z=StarweaveStudio-$V-mac-universal.zip
curl -sfL -o /tmp/s.zip https://github.com/WenzhuoFAN/claude-studio/releases/download/v$V/$Z
unpack() { rm -rf "$1"; mkdir -p "$1"; ditto -x -k /tmp/s.zip "$1"; }
unpack /tmp/a; ls /tmp/a
OLD=/Applications/ClaudeStudio.app; NEW="/Applications/Starweave Studio.app"; export APP="$OLD"
LS=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
name() { osascript -l JavaScript -e "ObjC.import('AppKit'); var u=\$.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier('io.github.claude-studio'); u.path.js+' | '+\$.NSFileManager.defaultManager.displayNameAtPath(u.path).js"; }
dock() { osascript -e 'tell application "System Events" to tell process "Dock" to get name of UI elements of list 1'; defaults read com.apple.dock persistent-apps | grep -E "file-label|_CFURLString\""; }

DB="/Library/Application Support/com.apple.TCC/TCC.db"
quit() { osascript -e 'tell application id "io.github.claude-studio" to quit'; sleep 3; pkill -f "Studio.app/Contents/"; sleep 1; }
privacy() { osascript -e 'tell application "System Settings" to quit'; sleep 2; pkill -x "System Settings"; pkill -f SecurityPrivacyExtension; sleep 1
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"; sleep 9; screencapture -x "shots/$1.png"; }
info() { echo "--- $1"; name; $LS -dump | grep -B2 -A40 -E "^path: .*(ClaudeStudio|Starweave Studio)\.app " | grep -E "^(path|name|displayName|localizedNames|bundle id|identifier|directory|reg date|trustedCodeSignatures|itemName):" ; mdfind "kMDItemCFBundleIdentifier == 'io.github.claude-studio'"; mdls -name kMDItemDisplayName -name kMDItemFSName "$NEW"; }

pin() { defaults write com.apple.dock persistent-apps -array "<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>/System/Applications/Calculator.app</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>" "<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>$OLD</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>"; killall Dock; sleep 4; }
running() { echo "--- $1"; pgrep -fl "Starweave Studio$"; ls -laO /Applications | grep -iE "studio"; name; dock; }
sudo sqlite3 "$DB" "insert or replace into access(service,client,client_type,auth_value,auth_reason,auth_version,flags) values('kTCCServiceScreenCapture','io.github.claude-studio',0,2,4,1,0)" && sudo killall tccd
install_old() { rm -rf "$OLD" "$NEW"; unpack /tmp/x; mv "/tmp/x/Starweave Studio.app" "$OLD"; xattr -dr com.apple.quarantine "$OLD"; $LS -f "$OLD"; pin; open "$OLD"; sleep 8; running "old app"; quit; }
echo "=== A: rename on quit"
install_old
node ui-check/helper.mjs "" 2>/dev/null; sleep 5; tail -3 /tmp/studio-data/update/update.log; running "renamed, closed"
osascript -e 'tell application "System Events" to tell process "Dock" to click (first UI element of list 1 whose name contains "Studio")'; sleep 9; running "opened from the Dock"; screencapture -x shots/1-dock.png; quit
echo "=== B: update with relaunch"
install_old
unpack /tmp/c; node ui-check/helper.mjs "/tmp/c/Starweave Studio.app" 1 2>/dev/null; sleep 14; tail -4 /tmp/studio-data/update/update.log; running "updated"; privacy 2-updated
sips -Z 1000 shots/*.png >/dev/null
exit 0
