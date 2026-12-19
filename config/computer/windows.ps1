$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
#pragma warning disable 0649
public static class StudioInput {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, INPUT[] input, int size);
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION data; }
    [StructLayout(LayoutKind.Explicit)] struct UNION {
        [FieldOffset(0)] public MOUSE mouse;
        [FieldOffset(0)] public KEY keyboard;
    }
    [StructLayout(LayoutKind.Sequential)] struct MOUSE {
        public int dx, dy; public uint mouseData, flags, time; public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct KEY {
        public ushort key, scan; public uint flags, time; public UIntPtr extra;
    }
    public static void Initialize() { SetProcessDPIAware(); }
    public static long Foreground() { return GetForegroundWindow().ToInt64(); }
    static void Send(INPUT input) {
        if (SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT))) != 1)
            throw new InvalidOperationException("系统拒绝模拟输入（可能是受保护或高权限的窗口）。");
    }
    static void Mouse(uint flags, uint data) {
        INPUT input = new INPUT(); input.data.mouse.flags = flags; input.data.mouse.mouseData = data; Send(input);
    }
    static void Keyboard(ushort vk, ushort scan, uint flags) {
        INPUT input = new INPUT(); input.type = 1; input.data.keyboard.key = vk;
        input.data.keyboard.scan = scan; input.data.keyboard.flags = flags; Send(input);
    }
    public static void Click(int x, int y, string button) {
        if (!SetCursorPos(x, y)) throw new InvalidOperationException("无法定位鼠标。");
        uint down = button == "right" ? 8u : 2u, up = button == "right" ? 16u : 4u;
        Mouse(down, 0); Mouse(up, 0);
        if (button == "double") { Thread.Sleep(80); Mouse(down,0); Mouse(up,0); }
    }
    public static void Type(string text) {
        foreach (char c in text) { Keyboard(0,(ushort)c,4); Keyboard(0,(ushort)c,6); }
    }
    public static void Scroll(int delta) { Mouse(0x0800, unchecked((uint)(delta * 120))); }
    static ushort Code(string key) {
        if (key.Length == 1) {
            char c = Char.ToUpperInvariant(key[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
        }
        switch (key.ToLowerInvariant()) {
            case "enter": return 13; case "tab": return 9; case "escape": case "esc": return 27;
            case "space": return 32; case "backspace": return 8; case "delete": return 46;
            case "left": return 37; case "up": return 38; case "right": return 39; case "down": return 40;
            case "home": return 36; case "end": return 35; case "pageup": return 33; case "pagedown": return 34;
            default: throw new ArgumentException("不支持的按键。");
        }
    }
    public static void Press(string key, string[] modifiers) {
        ushort vk = Code(key);
        var held = new System.Collections.Generic.List<ushort>();
        try {
            foreach (string modifier in modifiers) {
                ushort mod = modifier=="ctrl"? (ushort)17 : modifier=="shift"? (ushort)16 : modifier=="alt"? (ushort)18 : (ushort)91;
                Keyboard(mod,0,0); held.Add(mod);
            }
            uint extended = vk>=33 && vk<=40 || vk==46 ? 1u : 0u;
            Keyboard(vk,0,extended); Keyboard(vk,0,extended|2);
        } finally {
            for (int i=held.Count-1;i>=0;i--) Keyboard(held[i],0,2);
        }
    }
}
'@
try {
    [StudioInput]::Initialize()
    $op = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $front = [StudioInput]::Foreground().ToString()
    if ($front -eq '0') { $front = '' }
    if ($op.action -eq 'self-test') { $result = @{ok=$true} }
    elseif ($op.action -eq 'observe') {
        $nodes = @()
        $name = ''
        $accessible = $false
        try {
            Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
            $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]([StudioInput]::Foreground()))
            $name = [string]$root.Current.Name
            $accessible = $true
            $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
            $queue = New-Object System.Collections.Queue
            $queue.Enqueue($root)
            $visited = 0
            while ($queue.Count -gt 0 -and $visited -lt 260 -and $nodes.Count -lt 90) {
                $element = $queue.Dequeue()
                $visited++
                try {
                    $info = $element.Current
                    $label = [string]$info.Name
                    $bounds = $info.BoundingRectangle
                    if ($label -and !$info.IsOffscreen -and !$info.IsPassword -and !$bounds.IsEmpty -and $bounds.Width -gt 0 -and $bounds.Height -gt 0) {
                        if ($label.Length -gt 140) { $label = $label.Substring(0,140) }
                        $nodes += @{label=$label;role=[string]$info.ControlType.ProgrammaticName;x=$bounds.X+$bounds.Width/2;y=$bounds.Y+$bounds.Height/2}
                    }
                    $child = $walker.GetFirstChild($element)
                    for ($i=0; $null -ne $child -and $i -lt 80; $i++) {
                        $queue.Enqueue($child)
                        $child = $walker.GetNextSibling($child)
                    }
                } catch {}
            }
        } catch {}
        $result = @{ok=$true;front=$front;app=$name;elements=$nodes;accessibility=$accessible}
    } else {
        if (!$front -or !$op.front -or $op.front -ne $front) { throw '前台应用已变化，请重新观察。' }
        switch ($op.action) {
            'click' { [StudioInput]::Click([int]$op.x,[int]$op.y,[string]$op.button) }
            'type' { [StudioInput]::Type([string]$op.text) }
            'key' { [StudioInput]::Press([string]$op.key,[string[]]@($op.modifiers | Where-Object { $_ })) }
            'scroll' { [StudioInput]::Scroll([int]$op.delta) }
            default { throw '不支持的桌面操作。' }
        }
        $result = @{ok=$true}
    }
} catch { $result = @{ok=$false;error=[string]$_.Exception.Message} }
[Console]::WriteLine(($result | ConvertTo-Json -Depth 6 -Compress))
