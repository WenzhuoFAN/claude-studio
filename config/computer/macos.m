#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

static void reply(NSDictionary *value) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    if (data) [[NSFileHandle fileHandleWithStandardOutput] writeData:data];
    fputs("\n", stdout);
}

static id ax(AXUIElementRef element, CFStringRef name) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue(element, name, &value) != kAXErrorSuccess || !value) return nil;
    return CFBridgingRelease(value);
}

static NSString *shortText(id value) {
    if (![value isKindOfClass:NSString.class] || ![value length]) return @"";
    return [value length] > 140 ? [value substringToIndex:140] : value;
}

static void elements(AXUIElementRef element, NSMutableArray *out, int depth, int *visited) {
    if (!element || depth > 9 || ++*visited > 260 || out.count >= 90) return;
    NSString *role = shortText(ax(element, kAXRoleAttribute));
    NSString *subrole = shortText(ax(element, kAXSubroleAttribute));
    NSString *title = shortText(ax(element, kAXTitleAttribute));
    if (!title.length) title = shortText(ax(element, kAXDescriptionAttribute));
    if (!title.length && ![subrole isEqualToString:@"AXSecureTextField"]) title = shortText(ax(element, kAXValueAttribute));
    id pos = ax(element, kAXPositionAttribute), size = ax(element, kAXSizeAttribute);
    CGPoint p; CGSize s;
    if (title.length && pos && size &&
        CFGetTypeID((__bridge CFTypeRef)pos) == AXValueGetTypeID() &&
        CFGetTypeID((__bridge CFTypeRef)size) == AXValueGetTypeID() &&
        AXValueGetValue((__bridge AXValueRef)pos, kAXValueCGPointType, &p) &&
        AXValueGetValue((__bridge AXValueRef)size, kAXValueCGSizeType, &s) &&
        isfinite(p.x) && isfinite(p.y) && s.width > 0 && s.height > 0) {
        [out addObject:@{@"role":role, @"label":title, @"x":@(p.x + s.width/2), @"y":@(p.y + s.height/2)}];
    }
    id children = ax(element, kAXChildrenAttribute);
    if ([children isKindOfClass:NSArray.class]) for (id child in children) {
        if (*visited >= 260 || out.count >= 90) break;
        if (CFGetTypeID((__bridge CFTypeRef)child) == AXUIElementGetTypeID())
            elements((__bridge AXUIElementRef)child, out, depth+1, visited);
    }
}

static BOOL post(CGEventRef event) {
    if (!event) return NO;
    CGEventPost(kCGSessionEventTap, event);
    CFRelease(event);
    return YES;
}

static NSDictionary *observe(void) {
    NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
    NSMutableArray *out = [NSMutableArray array];
    if (app && AXIsProcessTrusted()) {
        AXUIElementRef root = AXUIElementCreateApplication(app.processIdentifier);
        AXUIElementSetMessagingTimeout(root, 0.25);
        id focused = ax(root, kAXFocusedWindowAttribute);
        int visited = 0;
        if (focused && CFGetTypeID((__bridge CFTypeRef)focused)==AXUIElementGetTypeID())
            elements((__bridge AXUIElementRef)focused, out, 0, &visited);
        CFRelease(root);
    }
    return @{@"ok":@YES, @"front":app ? [NSString stringWithFormat:@"%d",app.processIdentifier] : @"",
             @"app":app.localizedName ?: @"", @"elements":out, @"accessibility":@(AXIsProcessTrusted())};
}

static NSDictionary *operate(NSDictionary *a) {
    NSString *action = a[@"action"];
    if (!AXIsProcessTrusted() || !CGPreflightPostEventAccess())
        return @{@"ok":@NO,@"error":@"辅助功能或模拟输入权限未通过。"};
    NSString *front = a[@"front"];
    NSRunningApplication *currentApp = NSWorkspace.sharedWorkspace.frontmostApplication;
    NSString *current = currentApp ? [NSString stringWithFormat:@"%d",currentApp.processIdentifier] : @"";
    if (!front.length || !current.length || ![front isEqualToString:current]) return @{@"ok":@NO,@"error":@"前台应用已变化，请重新观察。"};
    BOOL ok = NO;
    if ([action isEqualToString:@"click"]) {
        CGPoint p = CGPointMake([a[@"x"] doubleValue], [a[@"y"] doubleValue]);
        NSString *b = a[@"button"];
        BOOL right = [b isEqualToString:@"right"];
        int count = [b isEqualToString:@"double"] ? 2 : 1;
        CGMouseButton button = right ? kCGMouseButtonRight : kCGMouseButtonLeft;
        CGEventType down = right ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
        CGEventType up = right ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
        ok = YES;
        for (int i=1;i<=count;i++) {
            CGEventRef d = CGEventCreateMouseEvent(NULL, down, p, button), u = CGEventCreateMouseEvent(NULL, up, p, button);
            if (d && u) {
                CGEventSetIntegerValueField(d,kCGMouseEventClickState,i);
                CGEventSetIntegerValueField(u,kCGMouseEventClickState,i);
                BOOL postedDown=post(d), postedUp=post(u);
                ok = ok && postedDown && postedUp;
            } else {
                if (d) CFRelease(d);
                if (u) CFRelease(u);
                ok=NO;
                break;
            }
            if (i<count) [NSThread sleepForTimeInterval:0.08];
        }
    } else if ([action isEqualToString:@"type"]) {
        NSString *s = a[@"text"];
        ok = YES;
        for (NSUInteger i=0;i<s.length;) {
            NSUInteger n=MIN((NSUInteger)16,s.length-i);
            if (i+n<s.length && CFStringIsSurrogateHighCharacter([s characterAtIndex:i+n-1])) n--;
            UniChar chars[16];
            [s getCharacters:chars range:NSMakeRange(i,n)];
            CGEventRef d=CGEventCreateKeyboardEvent(NULL,0,true);
            CGEventRef u=CGEventCreateKeyboardEvent(NULL,0,false);
            if (!d || !u) { if(d)CFRelease(d);if(u)CFRelease(u);ok=NO;break; }
            CGEventKeyboardSetUnicodeString(d,n,chars);
            BOOL postedDown=post(d), postedUp=post(u);
            if (!(postedDown && postedUp)) { ok=NO;break; }
            i+=n;
        }
    } else if ([action isEqualToString:@"scroll"]) {
        ok=post(CGEventCreateScrollWheelEvent(NULL,kCGScrollEventUnitLine,1,[a[@"delta"] intValue]));
    } else if ([action isEqualToString:@"key"]) {
        NSDictionary *keys=@{@"a":@0,@"s":@1,@"d":@2,@"f":@3,@"h":@4,@"g":@5,@"z":@6,@"x":@7,@"c":@8,@"v":@9,@"b":@11,@"q":@12,@"w":@13,@"e":@14,@"r":@15,@"y":@16,@"t":@17,@"1":@18,@"2":@19,@"3":@20,@"4":@21,@"6":@22,@"5":@23,@"9":@25,@"7":@26,@"8":@28,@"0":@29,@"o":@31,@"u":@32,@"i":@34,@"p":@35,@"enter":@36,@"l":@37,@"j":@38,@"k":@40,@"n":@45,@"m":@46,@"tab":@48,@"space":@49,@"backspace":@51,@"escape":@53,@"esc":@53,@"home":@115,@"pageup":@116,@"delete":@117,@"end":@119,@"pagedown":@121,@"left":@123,@"right":@124,@"down":@125,@"up":@126};
        NSNumber *key=keys[[a[@"key"] lowercaseString]];
        if (key) {
            CGEventFlags flags=0;
            for (NSString *m in a[@"modifiers"]) {
                if ([m isEqualToString:@"ctrl"]) flags|=kCGEventFlagMaskControl;
                if ([m isEqualToString:@"alt"]) flags|=kCGEventFlagMaskAlternate;
                if ([m isEqualToString:@"shift"]) flags|=kCGEventFlagMaskShift;
                if ([m isEqualToString:@"meta"]) flags|=kCGEventFlagMaskCommand;
            }
            CGEventRef d=CGEventCreateKeyboardEvent(NULL,key.unsignedShortValue,true), u=CGEventCreateKeyboardEvent(NULL,key.unsignedShortValue,false);
            if(d&&u) { CGEventSetFlags(d,flags);CGEventSetFlags(u,flags);BOOL postedDown=post(d),postedUp=post(u);ok=postedDown&&postedUp; }
            else { if(d)CFRelease(d);if(u)CFRelease(u); }
        }
    }
    return ok ? @{@"ok":@YES} : @{@"ok":@NO,@"error":@"系统未接受此键鼠操作。"};
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc==2 && strcmp(argv[1],"--self-test")==0) { reply(@{@"ok":@YES}); return 0; }
        NSData *data=[[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        id input=[NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![input isKindOfClass:NSDictionary.class]) { reply(@{@"ok":@NO,@"error":@"无效操作"}); return 1; }
        if ([input[@"action"] isEqualToString:@"observe"]) reply(observe());
        else reply(operate(input));
    }
    return 0;
}
