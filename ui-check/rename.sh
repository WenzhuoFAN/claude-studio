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
mv "/tmp/a/Starweave Studio.app" "$OLD"; xattr -dr com.apple.quarantine "$OLD"; $LS -f "$OLD"
defaults write com.apple.dock persistent-apps -array "<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>$OLD</string><key>_CFURLStringType</key><integer>0</integer></dict></dict></dict>"
killall Dock; sleep 3
sudo sqlite3 "$DB" "insert or replace into access(service,client,client_type,auth_value,auth_reason,auth_version,flags) values('kTCCServiceScreenCapture','io.github.claude-studio',0,2,4,1,0)" && sudo killall tccd
open "$OLD"; sleep 8; privacy 1-before; quit
unpack /tmp/c; node ui-check/helper.mjs "/tmp/c/Starweave Studio.app" 1 2>/dev/null; sleep 12; tail -2 /tmp/studio-data/update/update.log
ls -laO /Applications | grep -iE "studio"; pgrep -fl "Starweave Studio$"; dock; info "updated, with link"; privacy 2-with-link
killall Dock; sleep 3; dock
rm "$OLD"; info "link removed"; privacy 3-no-link
sudo killall tccd; privacy 4-tccd-restarted
killall Dock; sleep 3; dock; screencapture -x shots/5-dock-no-link.png
$LS -kill -r -domain local -domain system -domain user; sleep 3; $LS -f "$NEW"; info "launch services rebuilt"; privacy 6-ls-rebuilt
sips -Z 1000 shots/*.png >/dev/null
exit 0
