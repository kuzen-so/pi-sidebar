// Pi Sidebar —— 侧边栏终端里跑 pi（Claude Sidebar 同款架构）
// xterm.js 渲染 + python3 PTY 包装脚本分配伪终端，pi 以完整 TUI 运行，
// / 命令、技能展开、Ctrl+P 模型切换等全部原生可用。
const {
  Plugin,
  ItemView,
  PluginSettingTab,
  Setting,
  MarkdownView,
  Notice,
} = require("obsidian");
const { Terminal } = require("@xterm/xterm");
const { FitAddon } = require("@xterm/addon-fit");
const { spawn, execSync } = require("child_process");
const { StringDecoder } = require("string_decoder");
const fs = require("fs");
const os = require("os");
const path = require("path");

const VIEW_TYPE_PI_CHAT = "pi-sidebar-view";

const DEFAULT_SETTINGS = {
  piPath: "/Users/kuzen/.local/share/fnm/node-versions/v24.15.0/installation/bin/pi",
};

/* ------------------------------------------------------------------ */
/*  PTY 包装脚本：分配伪终端、转发 stdio、支持 resize、清理进程组        */
/*  resize 协议：stdin 里收到 \x1b]RESIZE;cols;rows\x07 时调整窗口大小   */
/* ------------------------------------------------------------------ */

const PTY_SCRIPT = `#!/usr/bin/env python3
import os, sys, pty, struct, fcntl, termios, select, signal, time

child_pid = None

def kill_group(sig):
    if child_pid:
        try:
            os.killpg(child_pid, sig)
        except OSError:
            pass

def on_signal(signum, frame):
    kill_group(signal.SIGTERM)
    time.sleep(0.3)
    kill_group(signal.SIGKILL)
    sys.exit(0)

def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def main():
    global child_pid
    if len(sys.argv) < 4:
        sys.exit("usage: pty.py cols rows shell [args...]")
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    shell, shell_args = sys.argv[3], sys.argv[3:]

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGHUP, on_signal)

    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(shell, shell_args)
        os._exit(1)
    child_pid = pid

    set_size(fd, cols, rows)
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    old = fcntl.fcntl(stdin_fd, fcntl.F_GETFL)
    fcntl.fcntl(stdin_fd, fcntl.F_SETFL, old | os.O_NONBLOCK)

    try:
        while True:
            r, _, _ = select.select([fd, stdin_fd], [], [], 0.05)
            for ready in r:
                if ready == fd:
                    try:
                        data = os.read(fd, 65536)
                    except OSError:
                        return
                    if not data:
                        return
                    os.write(stdout_fd, data)
                else:
                    try:
                        data = os.read(stdin_fd, 65536)
                    except OSError:
                        return
                    if not data:
                        return
                    while b"\\x1b]RESIZE;" in data:
                        i = data.index(b"\\x1b]RESIZE;")
                        try:
                            j = data.index(b"\\x07", i)
                            c, r2 = data[i + 9:j].decode().split(";")
                            set_size(fd, int(c), int(r2))
                            data = data[:i] + data[j + 1:]
                        except (ValueError, IndexError):
                            break
                    if data:
                        os.write(fd, data)
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                code = 0
                if hasattr(os, "waitstatus_to_exitcode"):
                    code = os.waitstatus_to_exitcode(status)
                sys.exit(code)
    finally:
        fcntl.fcntl(stdin_fd, fcntl.F_SETFL, old)
        kill_group(signal.SIGTERM)
        time.sleep(0.3)
        kill_group(signal.SIGKILL)

if __name__ == "__main__":
    main()
`;

/* ------------------------------------------------------------------ */
/*  终端视图                                                           */
/* ------------------------------------------------------------------ */

class PiTerminalView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf, plugin);
    this.plugin = plugin;
    this.term = null;
    this.fitAddon = null;
    this.proc = null;
    this.resizeObserver = null;
    this.lastFile = null; // 最近活跃的 md 笔记（供 📎 芯片）
  }

  getViewType() {
    return VIEW_TYPE_PI_CHAT;
  }

  getDisplayText() {
    return "Pi";
  }

  getIcon() {
    return "bot";
  }

  get vaultPath() {
    return this.app.vault.adapter.basePath;
  }

  async onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-sidebar");

    // ---- 顶栏：📎 芯片 + 新会话按钮 ----
    const header = contentEl.createDiv({ cls: "pi-header" });
    this.attachChip = header.createDiv({ cls: "pi-attach-chip" });
    this.attachChip.style.display = "none";
    this.attachLabel = this.attachChip.createSpan({ cls: "pi-attach-label" });
    this.attachChip.setAttr("title", "点击把笔记路径插入 pi 输入框");
    this.attachChip.addEventListener("click", () => this.insertNoteRef());

    const newBtn = header.createEl("button", {
      cls: "pi-icon-btn",
      text: "新会话",
      title: "重启 pi 进程（当前会话丢失）",
    });
    newBtn.addEventListener("click", () => this.restart());

    // ---- 终端容器 ----
    this.termHost = contentEl.createDiv({ cls: "pi-terminal-host" });

    // ---- 跟踪最近活跃的笔记 ----
    const curView = this.app.workspace.getActiveViewOfType(MarkdownView);
    this.lastFile = curView && curView.file ? curView.file : null;
    this.updateAttachChip();
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (view && view.file) {
          this.lastFile = view.file;
          this.updateAttachChip();
        }
      })
    );

    // 等 DOM 就绪再初始化终端（需要真实尺寸）
    requestAnimationFrame(() => this.initTerminal());
  }

  initTerminal() {
    if (!this.termHost || !this.termHost.isConnected) return;

    const monoFont =
      getComputedStyle(document.body).getPropertyValue("--font-monospace") ||
      "monospace";

    // 终端配色跟随 Obsidian 主题（不透明：xterm 透明背景有重影缺陷）
    const termTheme = () => {
      const s = getComputedStyle(this.termHost);
      return { background: s.backgroundColor, foreground: s.color };
    };

    this.term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: monoFont,
      theme: termTheme(),
      allowProposedApi: true,
    });

    // Obsidian 切换深浅主题 / 换主题时同步终端配色
    this.themeObserver = new MutationObserver(() => {
      if (this.term) this.term.options.theme = termTheme();
    });
    this.themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });
    this.fitAddon = new FitAddon();
    this.term.loadAddon(this.fitAddon);
    this.term.open(this.termHost);
    this.fitAddon.fit();

    this.term.onData((data) => {
      if (this.proc) this.proc.stdin.write(data);
    });

    // 尺寸变化 → 重新 fit + 通知 PTY 调整
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.term) return;
      try {
        this.fitAddon.fit();
      } catch {
        return;
      }
      this.sendResize();
    });
    this.resizeObserver.observe(this.termHost);

    this.startProcess();
  }

  sendResize() {
    if (this.proc && this.term) {
      this.proc.stdin.write(
        `\x1b]RESIZE;${this.term.cols};${this.term.rows}\x07`
      );
    }
  }

  /* ---------------- 进程 ---------------- */

  detectEnv() {
    const env = Object.assign({}, process.env, {
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
    const shell = env.SHELL || "/bin/zsh";
    // GUI 应用 PATH 很穷，从登录 shell 拿真实 PATH
    try {
      const out = execSync(`${shell} -lic 'echo "__PATH__"; echo "$PATH"'`, {
        encoding: "utf8",
        timeout: 5000,
      });
      const p = out.split("__PATH__\n")[1];
      if (p) env.PATH = p.trim().split("\n")[0];
    } catch (e) {
      console.warn("[pi-sidebar] PATH 探测失败，用默认 PATH", e);
    }
    // pi 所在目录补进 PATH
    const piPath = this.plugin.settings.piPath || "pi";
    if (piPath.includes("/")) {
      const dir = path.dirname(piPath);
      if (!env.PATH.includes(dir)) env.PATH = `${dir}:${env.PATH}`;
    }
    return { env, shell };
  }

  startProcess() {
    const ptyPath = path.join(os.tmpdir(), "pi_sidebar_pty.py");
    fs.writeFileSync(ptyPath, PTY_SCRIPT, { mode: 0o755 });

    const { env, shell } = this.detectEnv();
    const piCmd = this.plugin.settings.piPath || "pi";
    // pi 退出后落到交互 shell，可以自己再敲 pi 或点「新会话」
    const shellCmd = `"${piCmd}"; exec ${shell} -i`;

    this.proc = spawn(
      "python3",
      [ptyPath, String(this.term.cols), String(this.term.rows), shell, "-lc", shellCmd],
      { cwd: this.vaultPath, env, stdio: ["pipe", "pipe", "pipe"], detached: true }
    );

    const decoder = new StringDecoder("utf8");
    this.proc.stdout.on("data", (chunk) => {
      if (this.term) this.term.write(decoder.write(chunk));
    });
    this.proc.stderr.on("data", (chunk) => {
      console.error("[pi-sidebar pty]", chunk.toString());
    });
    this.proc.on("error", (e) => {
      new Notice(`Pi Sidebar: 启动失败 - ${e.message}`);
    });
    this.proc.on("exit", (code) => {
      this.proc = null;
      if (this.term) {
        this.term.write(`\r\n\x1b[90m[pi 进程已退出 (${code})，点「新会话」重启]\x1b[0m\r\n`);
      }
    });
  }

  killProcess() {
    if (!this.proc) return;
    const pid = this.proc.pid;
    this.proc = null;
    try {
      // detached 启动，包装脚本自成进程组组长，杀整组
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }

  restart() {
    this.killProcess();
    if (this.term) {
      this.term.reset();
      this.term.clear();
    }
    // 给旧进程一点退出时间再拉起新的
    setTimeout(() => this.startProcess(), 200);
  }

  /* ---------------- 📎 引用当前笔记 ---------------- */

  updateAttachChip() {
    const f = this.lastFile;
    if (f && f.extension === "md") {
      this.attachLabel.setText(`📎 ${f.basename}`);
      this.attachChip.setAttr("title", `${f.path}\n点击插入到 pi 输入框`);
      this.attachChip.style.display = "";
    } else {
      this.attachChip.style.display = "none";
    }
  }

  insertNoteRef() {
    const f = this.lastFile;
    if (!f || !this.proc) return;
    // 像用户打字一样写进终端，用户自己决定何时回车
    this.proc.stdin.write(`参考笔记：${f.path} `);
    if (this.term) this.term.focus();
  }

  /* ---------------- 清理 ---------------- */

  async onClose() {
    this.killProcess();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.themeObserver) {
      this.themeObserver.disconnect();
      this.themeObserver = null;
    }
    if (this.term) {
      this.term.dispose();
      this.term = null;
    }
  }
}

/* ------------------------------------------------------------------ */
/*  设置页                                                             */
/* ------------------------------------------------------------------ */

class PiSidebarSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Pi Sidebar" });

    new Setting(containerEl)
      .setName("pi 可执行文件路径")
      .setDesc("pi CLI 的完整路径（终端里 which pi 的结果）")
      .addText((t) =>
        t.setValue(this.plugin.settings.piPath).onChange(async (v) => {
          this.plugin.settings.piPath = v.trim();
          await this.plugin.saveSettings();
        })
      );
  }
}

/* ------------------------------------------------------------------ */
/*  插件主体                                                           */
/* ------------------------------------------------------------------ */

module.exports = class PiSidebarPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(
      VIEW_TYPE_PI_CHAT,
      (leaf) => new PiTerminalView(leaf, this)
    );

    this.addRibbonIcon("bot", "打开 Pi 侧边栏", () => this.activateView());

    this.addCommand({
      id: "open-pi-sidebar",
      name: "打开 Pi 侧边栏",
      callback: () => this.activateView(),
    });

    this.addSettingTab(new PiSidebarSettingTab(this.app, this));

    // 布局就绪后自动打开右侧栏（不用点左边图标）
    this.app.workspace.onLayoutReady(() => this.activateView());
  }

  async onunload() {
    // 视图 onClose 会杀进程；这里兜底
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_PI_CHAT);
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_PI_CHAT)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE_PI_CHAT, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
};
