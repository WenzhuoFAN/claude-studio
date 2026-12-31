set -x
mkdir -p shots; V=2.9.2; Z=StarweaveStudio-$V-mac-universal.zip
curl -sfL -o /tmp/s.zip https://github.com/WenzhuoFAN/claude-studio/releases/download/v$V/$Z
unpack() { rm -rf "$1"; mkdir -p "$1"; ditto -x -k /tmp/s.zip "$1"; }
unpack /tmp/a; ls /tmp/a
OLD=/Applications/ClaudeStudio.app; NEW="/Applications/Starweave Studio.app"; export APP="$OLD"
LS=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
name() { osascript -l JavaScript -e "ObjC.import('AppKit'); var u=\$.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier('io.github.claude-studio'); u.path.js+' | '+\$.NSFileManager.defaultManager.displayNameAtPath(u.path).js"; }
dock() { osascript -e 'tell application "System Events" to tell process "Dock" to get {name, value of attribute "AXURL"} of UI elements of list 1' | tr ',' '\n' | grep -iE "studio|starweave" ; }
mv "/tmp/a/Starweave Studio.app" "$OLD"; xattr -dr com.apple.quarantine "$OLD"; $LS -f "$OLD"
defaults write com.apple.dock persistent-apps -array "<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>$OLD</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>"
killall Dock; sleep 5
open "$OLD"; sleep 12; name; dock; pgrep -fl "Starweave Studio$"; screencapture -x shots/1-before.png
osascript -e 'tell application id "io.github.claude-studio" to quit'; sleep 5; pkill -f "$OLD/Contents/"; sleep 2
echo "=== A: rename on quit"
node ui-check/helper.mjs ""; sleep 4; cat /tmp/studio-data/update/update.log
ls -laO /Applications | grep -iE "studio"; name; dock; screencapture -x shots/2-renamed.png
echo "=== open through the former path (what an old Dock item does)"
open "$OLD"; sleep 12; pgrep -fl "Starweave Studio$"; name; dock; screencapture -x shots/3-open-old-path.png
osascript -e 'tell application id "io.github.claude-studio" to quit'; sleep 5; pkill -f "Studio.app/Contents/"; sleep 2
echo "=== click the Dock item"
osascript -e 'tell application "System Events" to tell process "Dock" to click (first UI element of list 1 whose name contains "Studio")'; sleep 12; pgrep -fl "Starweave Studio$"; dock; screencapture -x shots/4-dock-click.png
osascript -e 'tell application id "io.github.claude-studio" to quit'; sleep 5; pkill -f "Studio.app/Contents/"; sleep 2
echo "=== B: update from ClaudeStudio.app with relaunch"
rm -rf "$OLD" "$NEW"; unpack /tmp/b; mv "/tmp/b/Starweave Studio.app" "$OLD"; $LS -f "$OLD"; killall Dock; sleep 3; unpack /tmp/c
node ui-check/helper.mjs "/tmp/c/Starweave Studio.app" 1; sleep 16; cat /tmp/studio-data/update/update.log
ls -laO /Applications | grep -iE "studio"; pgrep -fl "Starweave Studio$"; name; dock; screencapture -x shots/5-updated.png
codesign --verify --deep --strict "$NEW" && echo signature ok
$LS -dump | grep -E "^path: .*(ClaudeStudio|Starweave)" | sort -u
echo "=== privacy list"
sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "select service,client,client_type,auth_value from access where client like '%studio%'"
sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "insert or replace into access(service,client,client_type,auth_value,auth_reason,auth_version,flags) values('kTCCServiceScreenCapture','io.github.claude-studio',0,2,4,1,0)" && sudo killall tccd
open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"; sleep 12; screencapture -x shots/6-privacy.png
exit 0
