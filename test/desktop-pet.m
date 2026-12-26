// Run on macOS from the repository root. This briefly displays the real panels.
// tmp=$(mktemp -d)
// clang -fobjc-arc -framework Cocoa -framework ImageIO -framework CoreGraphics test/desktop-pet.m -o "$tmp/test-pet"
// "$tmp/test-pet"
// Optional COBOT_PET_SCREENSHOT=/tmp/pet.png captures only the native views.
// COBOT_PET_CAPTIONS=/tmp writes light and dark status samples to an existing folder.
// COBOT_PET_AVATAR selects a trusted local pack for this capture.
// COBOT_PET_PREVIEW captures a sample plain-text notification instead of the generic success label.
#define main CoBotPetMain
#import "../native/CoBotPet.m"
#undef main

@interface TestPetDrop : NSObject
@property(nonatomic, strong) NSPasteboard *draggingPasteboard;
@end
@implementation TestPetDrop
@end

static void waitFor(double seconds) {
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:seconds]];
}

static void checkMenuAppearance(NSMenu *menu, NSAppearanceName expected) {
    NSArray *names = @[NSAppearanceNameAqua, NSAppearanceNameDarkAqua];
    assert([[menu.effectiveAppearance bestMatchFromAppearancesWithNames:names] isEqual:expected]);
    for (NSMenuItem *item in menu.itemArray)
        if (item.submenu) checkMenuAppearance(item.submenu, expected);
}

// Exercise the same JSON boundary as the helper's stdout. NSNumber equality
// alone cannot distinguish the integers 0 and 1 from false and true.
static void checkToggle(NSMenu *menu, NSString *group, NSString *label, NSString *key, BOOL current) {
    NSMenuItem *item = [[menu itemWithTitle:group].submenu itemWithTitle:label];
    assert(item && (item.state == NSControlStateValueOn) == current);
    NSData *data = [NSJSONSerialization dataWithJSONObject:item.representedObject options:0 error:nil];
    NSDictionary *event = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    assert([event[@"type"] isEqual:@"options"]);
    assert(event[@"options"][key] == (current ? @NO : @YES));
}

static NSDictionary *setup(NSString *folder) {
    NSData *manifest = [NSData dataWithContentsOfFile:[folder stringByAppendingPathComponent:@"avatar.json"]];
    NSDictionary *avatar = [NSJSONSerialization JSONObjectWithData:manifest options:0 error:nil];
    NSDictionary *spec = avatar[@"pet"];
    NSString *(^url)(NSString *) = ^NSString *(NSString *file) {
        NSData *bytes = [NSData dataWithContentsOfFile:[folder stringByAppendingPathComponent:file]];
        assert(bytes.length);
        return [NSString stringWithFormat:@"data:image/%@;base64,%@", file.pathExtension,
            [bytes base64EncodedStringWithOptions:0]];
    };
    NSMutableDictionary *pack = [@{@"type":@"setup", @"lang":@"zh", @"motion":@YES, @"idle":url(spec[@"idle"]),
        @"options":@{@"motion":@YES, @"wander":@YES, @"follow":@YES}, @"selected":avatar[@"id"],
        @"portrait":url(avatar[@"portrait"][@"idle"]),
        @"characters":@[@{@"id":avatar[@"id"], @"name":avatar[@"name"][@"zh"]}]} mutableCopy];
    for (NSString *group in @[@"states", @"actions"]) {
        NSMutableDictionary *clips = [NSMutableDictionary dictionary];
        for (NSString *name in spec[group]) clips[name] = url(spec[group][name]);
        pack[group] = clips;
    }
    return pack;
}

static void capture(NSWindow *avatar, NSWindow *bubble, NSString *file) {
    NSRect bounds = NSUnionRect(avatar.frame, bubble.frame);
    NSImage *image = [[NSImage alloc] initWithSize:bounds.size];
    [image lockFocus];
    for (NSWindow *window in @[avatar, bubble]) {
        NSView *view = window.contentView;
        NSBitmapImageRep *rep = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
        [view cacheDisplayInRect:view.bounds toBitmapImageRep:rep];
        [rep drawInRect:NSOffsetRect(window.frame, -bounds.origin.x, -bounds.origin.y)];
    }
    [image unlockFocus];
    NSBitmapImageRep *out = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
    NSData *png = [out representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    assert([png writeToFile:file atomically:YES]);
}

static void checkCaption(Pet *pet, NSPanel *win, NSDictionary *pack) {
    NSString *samples = NSProcessInfo.processInfo.environment[@"COBOT_PET_CAPTIONS"];
    NSDictionary *file = @{@"type":@"status", @"mood":@"working", @"activity":@"file"};
    NSDictionary *idle = @{@"type":@"status", @"mood":@"idle", @"activity":@"idle"};
    [pet receive:file];
    NSPanel *caption = [pet valueForKey:@"caption"];
    PetCaption *label = (PetCaption *)caption.contentView;
    assert(caption.visible && caption.ignoresMouseEvents && !caption.keyWindow);
    assert([label.title isEqual:@"正在读取文件"] && [pet.accessibilityValue isEqual:label.title]);
    assert(NSMaxY(caption.frame) <= NSMinY(win.frame));
    assert(fabs(NSMidX(caption.frame) - NSMidX(win.frame)) <= 1);
    [pet receive:@{@"type":@"status", @"unread":@NO}];
    assert([label.title isEqual:@"正在读取文件"]);
    [pet receive:@{@"type":@"status", @"activity":@"working", @"activeCount":@3}];
    assert([label.title isEqual:@"3 项任务进行中"]);
    [pet receive:@{@"type":@"status", @"mood":@"working", @"activity":@"search"}];
    assert([label.title isEqual:@"正在搜索网页"]);
    [pet dock];
    assert(NSMinY(caption.frame) >= NSMaxY(win.frame));
    [pet receive:@{@"type":@"status", @"bubble":@"New update"}];
    NSPanel *bubble = [pet valueForKey:@"bubble"];
    assert(bubble.visible && !NSIntersectsRect(caption.frame, bubble.frame));
    [pet closeBubble];
    [pet position:NSMakePoint(1e6,1e6) save:NO];
    assert(NSContainsRect(win.screen.visibleFrame, caption.frame));
    [pet focus];
    assert(!caption.visible);
    [pet endFocus];
    assert(caption.visible);
    [pet reset];
    [pet receive:@{@"type":@"status", @"mood":@"working", @"activity":@"private-path"}];
    assert(!caption.visible && !label.title.length);
    [pet receive:file];
    NSMutableDictionary *options = [pack mutableCopy];
    options[@"lang"] = @"en";
    options[@"motion"] = @NO;
    [pet receive:options];
    assert(caption.visible && [label.title isEqual:@"Reading a file"]);
    [pet receive:pack];
    assert([label.title isEqual:@"正在读取文件"]);
    NSDictionary *done = @{@"type":@"status", @"mood":@"idle", @"action":@"success"};
    [pet receive:done];
    [pet receive:@{@"type":@"status", @"mood":@"waiting", @"action":@"success"}];
    assert([label.title isEqual:@"等你确认"]);
    [pet receive:done];
    waitFor(1.8);
    assert([label.title isEqual:@"任务已完成"] && caption.visible);
    waitFor(1.35);
    assert(!caption.visible);
    if (samples) {
        [pet receive:setup(@"avatars/whale-girl")];
        for (NSString *key in @[@"check", @"file", @"writing", @"waiting"]) {
            NSString *mood = [key isEqual:@"writing"] ? @"speaking" : [key isEqual:@"waiting"] ? key : @"working";
            [pet receive:@{@"type":@"theme", @"theme":[mood isEqual:@"working"] ? @"light" : @"dark"}];
            [pet receive:@{@"type":@"status", @"mood":mood, @"activity":key}];
            waitFor(.25);
            capture(win, caption, [samples stringByAppendingPathComponent:[key stringByAppendingString:@".png"]]);
        }
        [pet receive:pack];
    }
    [pet receive:idle];
    assert(!caption.visible);
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [NSApp finishLaunching];
        Pet *pet = [[Pet alloc] initWithFrame:NSMakeRect(0, 0, PetSize, PetSize)];
        NSPanel *win = panel(pet);
        NSDictionary *pack = setup(@"avatars/inkdot");
        NSAppearance *initial = NSApp.appearance;
        [pet receive:pack];
        assert(NSApp.appearance == initial);
        assert(win.isVisible && !win.keyWindow && !win.opaque && win.level == NSFloatingWindowLevel);
        assert(!win.hidesOnDeactivate && (win.styleMask & NSWindowStyleMaskNonactivatingPanel));
        assert([pet.accessibilityRole isEqual:NSAccessibilityButtonRole] && pet.accessibilityLabel.length);
        assert([pet accessibilityPerformPress]);
        assert([[pet valueForKey:@"chat"] visible]);
        [[pet valueForKey:@"chat"] close];
        checkCaption(pet, win, pack);

        [pet receive:@{@"type":@"status", @"mood":@"working"}];
        if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
            NSImage *first = [pet valueForKey:@"image"];
            waitFor(0.4);
            assert([pet valueForKey:@"image"] != first);
            [pet receive:@{@"type":@"status", @"mood":@"waiting", @"action":@"success"}];
            assert([pet valueForKey:@"asset"] == pack[@"actions"][@"success"]);
            waitFor(1.7);
            assert([pet valueForKey:@"asset"] == pack[@"states"][@"waiting"]);
            [pet receive:@{@"type":@"status", @"mood":@"idle"}];
            [pet sleep];
            assert([pet valueForKey:@"asset"] == pack[@"states"][@"sleeping"]);
        }

        // Simulate a drag without moving the user's cursor or posting global events.
        NSPoint start = win.frame.origin;
        NSEvent *event = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown location:NSMakePoint(50, 50)
            modifierFlags:0 timestamp:0 windowNumber:win.windowNumber context:nil eventNumber:1 clickCount:1 pressure:1];
        [pet mouseDown:event];
        NSPoint mouse = NSEvent.mouseLocation;
        [pet setValue:[NSValue valueWithPoint:NSMakePoint(mouse.x + 95, mouse.y - 115)] forKey:@"press"];
        [pet mouseDragged:event];
        [pet mouseUp:event];
        assert(NSMinX(win.frame) < start.x && NSMinY(win.frame) > start.y);
        NSDictionary *notice = @{@"type":@"status", @"mood":@"idle", @"bubble":@"A task is complete.",
            @"activeCount":@2, @"unread":@YES};
        [pet receive:notice];
        NSPanel *bubble = [pet valueForKey:@"bubble"];
        Bubble *card = (Bubble *)bubble.contentView;
        assert(!card.preview && !card.actions.firstObject.hidden && [[pet valueForKey:@"unread"] boolValue]);
        NSString *preview = @"有 2 个新 PR 等你评审，建议先看 #1451。";
        NSDictionary *update = @{@"type":@"status", @"bubble":preview, @"hasPreview":@YES, @"unread":@YES};
        NSDictionary *clear = @{@"type":@"status", @"clearBubble":@YES};
        NSDictionary *task = @{@"type":@"status", @"bubble":@"小测完成了任务", @"taskAlert":@15, @"unread":@YES};
        [pet receive:task];
        assert([card.taskAlert isEqual:@15] && [card.actions.firstObject.title isEqual:@"查看任务"]);
        assert(card.actions[1].hidden && card.actions[2].hidden && !card.closeButton.hidden);
        [pet receive:clear];
        assert(!bubble.visible && !card.taskAlert);
        [pet receive:task];
        [card mouseUp:event];
        assert(!bubble.visible && !card.taskAlert && ![[pet valueForKey:@"chat"] visible]);
        [pet receive:@{@"type":@"status", @"bubble":@"2 个任务已完成", @"taskAlert":@16, @"batch":@YES}];
        assert([card.actions.firstObject.title isEqual:@"查看最新"]);
        [card.actions.firstObject performClick:nil];
        assert(!bubble.visible && !card.taskAlert);
        [pet receive:task];
        [pet receive:notice];
        assert(!card.taskAlert && !card.actions[1].hidden && !card.actions[2].hidden);
        for (NSString *text in @[preview, @"Review ArtifactsAccelerationBuilder.RetryInterruptedJobs before release.", @"<b>会议</b> & 2<5"]) {
            [pet receive:@{@"type":@"status", @"bubble":text, @"hasPreview":@YES}];
            assert(bubble.visible && [card.label.stringValue isEqual:text]);
            assert(NSContainsRect(card.bounds, card.label.frame) && NSMinY(card.label.frame) > NSMaxY(card.actions.firstObject.frame));
            if (text.length > 20) assert(NSHeight(card.label.frame) > card.label.font.pointSize * 1.5);
            [pet receive:clear];
            assert(!bubble.visible && !card.label.stringValue.length && [[pet valueForKey:@"unread"] boolValue]);
        }
        [pet receive:update];
        [pet receive:notice];
        [pet receive:clear];
        assert(bubble.visible && [card.label.stringValue isEqual:notice[@"bubble"]]);
        [pet position:NSMakePoint(1e6, 1e6) save:NO];
        assert(NSContainsRect(win.screen.visibleFrame, win.frame));
        assert(bubble.visible && NSContainsRect(win.screen.visibleFrame, bubble.frame));
        [card.actions.lastObject performClick:nil];
        assert(!bubble.visible);
        [pet receive:notice];
        assert(bubble.visible);
        [pet receive:@{@"type":@"status", @"unread":@NO}];
        assert(!bubble.visible && ![[pet valueForKey:@"unread"] boolValue]);
        [pet mouseEntered:event];
        [pet hover];
        [pet receive:clear];
        assert(bubble.visible && card.preview && card.actions.firstObject.hidden);
        assert([card.label.stringValue containsString:@"2"]);
        [pet receive:@{@"type":@"status", @"overview":@"2 个任务进行中 · 1 个等你处理"}];
        assert([card.label.stringValue isEqual:@"2 个任务进行中 · 1 个等你处理"]);
        [pet receive:@{@"type":@"status", @"overview":@""}];
        assert(![card.label.stringValue containsString:@"等你处理"]);
        [pet mouseExited:event];
        [pet receive:notice];
        assert(!card.preview && bubble.visible);
        [pet receive:@{@"type":@"reset"}];
        [pet mouseDown:event];
        [pet mouseUp:event];
        assert(!bubble.visible);
        if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion)
            assert([pet valueForKey:@"asset"] == pack[@"actions"][@"petted"]);
        CoBotChat *chat = [pet valueForKey:@"chat"];
        waitFor(NSEvent.doubleClickInterval + 0.15);
        assert(chat.visible && ![[pet valueForKey:@"unread"] boolValue]);
        [chat close];

        // Double-clicks and long presses pet the character in place.
        NSEvent *twice = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown location:NSMakePoint(50, 50)
            modifierFlags:0 timestamp:0 windowNumber:win.windowNumber context:nil eventNumber:2 clickCount:2 pressure:1];
        [pet mouseDown:event];
        [pet mouseUp:event];
        [pet mouseDown:twice];
        [pet mouseUp:twice];
        waitFor(NSEvent.doubleClickInterval + 0.10);
        assert(!chat.visible);
        [pet mouseDown:event];
        waitFor(0.65);
        assert([[pet valueForKey:@"held"] boolValue]);
        [pet mouseUp:event];
        assert(!chat.visible);

        // A file drop opens a draft. Only the plugin can resolve a token.
        TestPetDrop *drop = [TestPetDrop new];
        drop.draggingPasteboard = NSPasteboard.pasteboardWithUniqueName;
        [drop.draggingPasteboard writeObjects:@[[NSURL fileURLWithPath:@"/tmp/cobot-example.md"]]];
        assert([pet draggingEntered:(id)drop] == NSDragOperationCopy);
        assert([pet performDragOperation:(id)drop]);
        [drop.draggingPasteboard releaseGlobally];
        assert(chat.visible);
        NSDictionary *view = @{@"type":@"view", @"enabled":@YES, @"messages":@[
            @{@"role":@"assistant", @"id":@"1", @"text":@"Example reply"}]};
        [pet receive:view];
        [pet receive:@{@"type":@"result", @"op":@"drop", @"ok":@YES, @"files":@[@{@"token":@"@demo/cobot-example.md"}]}];
        NSTextView *editor = [chat valueForKey:@"editor"];
        assert([editor.string containsString:@"@demo/cobot-example.md"]);
        NSTextView *history = [chat valueForKey:@"history"];
        assert([history.string containsString:@"Example reply"]);
        [pet focus];
        assert(!win.visible && !chat.visible && !history.string.length && !editor.string.length);
        [pet receive:notice];
        assert(!bubble.visible);
        [pet reset];
        assert(win.visible && !chat.visible);
        [pet mini:@"chat"];
        [pet receive:view];
        editor = [chat valueForKey:@"editor"];
        assert(chat.visible && editor.editable && [editor.string containsString:@"@demo/cobot-example.md"]);
        [pet receive:@{@"type":@"theme", @"theme":@"light"}];
        checkMenuAppearance([pet commands], NSAppearanceNameAqua);
        [pet receive:@{@"type":@"theme", @"theme":@"dark"}];
        checkMenuAppearance([pet commands], NSAppearanceNameDarkAqua);
        assert(chat.visible && [editor.string containsString:@"@demo/cobot-example.md"]);
        [chat close];

        NSMenu *menu = [pet commands];
        checkToggle(menu, @"外观与互动", @"桌宠动画", @"motion", YES);
        checkToggle(menu, @"外观与互动", @"视线跟随", @"follow", YES);
        checkToggle(menu, @"外观与互动", @"空闲活动", @"wander", YES);
        checkToggle(menu, @"外观与互动", @"全屏时隐藏", @"hideFullscreen", NO);
        checkToggle(menu, @"外观与互动", @"关闭气泡提醒", @"quiet", NO);
        checkToggle(menu, @"外观与互动", @"鼠标穿透（在设置中关闭）", @"clickThrough", NO);
        checkToggle(menu, @"位置", @"固定位置", @"locked", NO);
        assert(![menu itemWithTitle:@"新建任务"] && ![menu itemWithTitle:@"提醒与简报"]);
        assert([menu itemWithTitle:@"隐藏 30 分钟"].action == @selector(focus));
        assert([menu itemWithTitle:@"关闭桌宠"].action == @selector(hidePet));
        assert([[[menu itemWithTitle:@"快速对话"] representedObject][@"tab"] isEqual:@"chat"]);
        [pet choose:[menu itemWithTitle:@"任务进度"]];
        [pet receive:view];
        NSSegmentedControl *tabs = [chat valueForKey:@"tabs"];
        assert(chat.visible && tabs.segmentCount == 2 && tabs.selectedSegment == 1);
        assert([[tabs labelForSegment:0] isEqual:@"对话"] && [[tabs labelForSegment:1] isEqual:@"任务"]);
        tabs.selectedSegment = 0;
        [chat switchTab];
        assert([[[chat valueForKey:@"history"] string] containsString:@"Example reply"]);
        [chat close];

        NSMutableDictionary *configured = [pack mutableCopy];
        configured[@"theme"] = @"light";
        configured[@"options"] = @{@"size":@160, @"opacity":@60, @"locked":@YES, @"clickThrough":@YES, @"quiet":@YES};
        [pet receive:configured];
        checkMenuAppearance([pet commands], NSAppearanceNameAqua);
        checkToggle([pet commands], @"外观与互动", @"视线跟随", @"follow", NO);
        assert(NSEqualPoints([[pet valueForKey:@"gaze"] pointValue], NSZeroPoint));
        NSMenu *position = [[pet commands] itemWithTitle:@"位置"].submenu;
        assert([position itemWithTitle:@"固定位置"].state == NSControlStateValueOn);
        assert(win.ignoresMouseEvents && NSWidth(win.frame) == 160 && fabs(win.alphaValue - 0.60) < 0.01);
        assert(![pet accessibilityPerformPress]);
        [pet receive:notice];
        assert(!bubble.visible);
        start = win.frame.origin;
        [pet mouseDown:event];
        [pet setValue:[NSValue valueWithPoint:NSMakePoint(mouse.x+40, mouse.y-10)] forKey:@"press"];
        [pet mouseDragged:event];
        [pet mouseUp:event];
        assert(NSEqualPoints(start, win.frame.origin));
        configured[@"options"] = @{@"clickThrough":@YES};
        [pet receive:configured];
        [pet receive:update];
        assert(bubble.visible && card.preview && bubble.ignoresMouseEvents);
        [pet receive:clear];
        assert(!bubble.visible && !card.label.stringValue.length && [[pet valueForKey:@"unread"] boolValue]);
        [pet receive:pack];
        assert(!win.ignoresMouseEvents && NSWidth(win.frame) == PetSize);
        [pet dock];
        assert(NSMinY(win.frame) == NSMinY(win.screen.visibleFrame));
        [pet reset];
        [pet receive:notice];
        [card.actions.firstObject performClick:nil];
        assert(!chat.visible && !bubble.visible);
        [pet receive:notice];
        [card.actions[1] performClick:nil];
        assert(chat.visible && !bubble.visible);
        [pet hidePet];
        assert(!chat.visible);

        [pet receive:@{@"type":@"setup", @"motion":@NO, @"idle":pack[@"idle"], @"actions":pack[@"actions"]}];
        [pet receive:@{@"type":@"status", @"mood":@"working", @"action":@"success"}];
        assert([pet valueForKey:@"asset"] == pack[@"idle"]);
        [pet receive:@{@"type":@"setup", @"motion":@YES, @"idle":pack[@"idle"]}];
        assert(![[pet valueForKey:@"moving"] boolValue]);

        NSDictionary *env = NSProcessInfo.processInfo.environment;
        if (env[@"COBOT_PET_SCREENSHOT"]) {
            [pet receive:setup(env[@"COBOT_PET_AVATAR"] ?: @"avatars/inkdot")];
            NSData *data = [NSData dataWithContentsOfFile:@"locale/zh.json"];
            NSDictionary *locale = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            NSString *sample = env[@"COBOT_PET_PREVIEW"];
            [pet receive:@{@"type":@"status", @"mood":@"idle", @"action":sample ? @"greeting" : @"success",
                @"unread":@YES, @"hasPreview":@(sample != nil), @"bubble":sample ?: locale[@"ui"][@"pet.complete"]}];
            waitFor(0.6);
            capture(win, bubble, env[@"COBOT_PET_SCREENSHOT"]);
        }
        [win orderOut:nil];
        [bubble orderOut:nil];
    }
}
