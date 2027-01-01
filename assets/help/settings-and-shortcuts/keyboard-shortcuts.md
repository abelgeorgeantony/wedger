title: Keyboard shortcuts
summary: View and customize Wedger's keyboard shortcuts.
keywords: shortcuts, hotkeys, keybindings, keys, customize, remapping, ctrl, cmd, alt, shift
---

Wedger's keyboard shortcuts work across the workspace and can be customized anytime in [Settings](wedger:settings). The table below always reflects your **current** bindings:

```shortcuts
```

## How do I change a shortcut?

1. Open [Settings](wedger:settings) ([[shortcut:openSettings]]) and scroll to **Keyboard shortcuts**.
2. Click **Change** next to the command you want to remap, then press the new key combination.
3. Press [[kbd:Esc]] (or [[kbd:Tab]]) to cancel capturing, click **Clear** to unassign a command, or click **Reset shortcuts** to restore every shortcut to its default.

## Rules & behaviour

- **Required modifiers**: shortcuts must include `Ctrl` (`⌘` on macOS) or `Alt + Shift` together so plain keys never interfere with typing. Standard browser and text-editing combinations (such as `Ctrl+C`, `Ctrl+W`, `Ctrl+F`) are reserved and cannot be overridden.
- **Save cannot be cleared**: **Save active file** always keeps a binding so the browser's own "Save page" dialog never pops up accidentally.
- **Typing vs. global commands**: most modified commands (such as Save, Search, Open Help, and tab switching) work even while focused inside an editor, while **Add transaction** only triggers outside text inputs.
- **Saved in `wedger.config`**: custom desktop shortcuts are stored as OS-agnostic `Mod+...` overrides under `desktop.shortcuts` in `wedger.config` and sync automatically when GitHub sync is connected.
