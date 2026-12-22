import { useState } from "react";
import { Badge } from "../../../src/web/ui/badge.tsx";
import { TargetButton, TargetIconButton } from "../../../src/web/ui/button.tsx";
import { Chip } from "../../../src/web/ui/chip.tsx";
import { TargetField } from "../../../src/web/ui/input.tsx";
import { Loader } from "../../../src/web/ui/loader.tsx";
import { CommandList, commandListProps, Menu, MenuChoice, MenuItem, MenuLine, moveCommand, type CommandItem } from "../../../src/web/ui/menu.tsx";
import { GroupTitle, Row } from "../../../src/web/ui/row.tsx";
import { StateMark, type TargetState } from "../../../src/web/ui/status-glyphs.tsx";
import { TargetSwitch } from "../../../src/web/ui/switch.tsx";
import * as icons from "../../../src/web/ui/target-icons.ts";
import { LONG_NAME } from "./data.ts";
import { Case, Force, Part } from "./shell.tsx";

const { FileText, Folder, Monitor, MoreHorizontal, Pin, Plus } = icons;
const STATES: readonly TargetState[] = ["working", "needsYou", "waiting", "error", "notDone", "done"];
const nothing = () => {};

export function BaseParts() {
  const [on, setOn] = useState(true);
  return (
    <Part id="base" name="底座" about="12 个零件都用到的按钮、开关、输入框、状态标记和图标。">
      <Case name="按钮" id="buttons">
        <div className="live-buttons">
          <TargetButton kind="main">Create</TargetButton>
          <TargetButton kind="stop">Archive</TargetButton>
          <TargetButton>Cancel</TargetButton>
          <TargetButton size="small">Try again</TargetButton>
          <TargetButton kind="main" off>Create</TargetButton>
          <TargetButton kind="main" busy>Create</TargetButton>
          <TargetButton kind="stop" busy>Cancel it</TargetButton>
          <TargetIconButton aria-label="More"><MoreHorizontal /></TargetIconButton>
          <TargetIconButton aria-label="Add files" disabled><Plus /></TargetIconButton>
        </div>
      </Case>
      {(["hover", "active", "focus-visible"] as const).map((state) => (
        <Case key={state} name={{ hover: "按钮，指针经过", active: "按钮，按下", "focus-visible": "按钮，键盘焦点" }[state]}>
          <Force as={state} on="button"><div className="live-buttons">
            <TargetButton kind="main">Create</TargetButton>
            <TargetButton kind="stop">Archive</TargetButton>
            <TargetButton>Cancel</TargetButton>
            <TargetIconButton aria-label="More"><MoreHorizontal /></TargetIconButton>
          </div></Force>
        </Case>
      ))}
      <Case name="开关：开关、正在保存、不能点">
        <div className="live-buttons">
          <TargetSwitch aria-label="Notifications" checked={on} onCheckedChange={setOn} />
          <TargetSwitch aria-label="Saving" checked busy onCheckedChange={nothing} />
          <TargetSwitch aria-label="Locked" checked={false} disabled onCheckedChange={nothing} />
        </div>
      </Case>
      <Case name="输入框" width={260}><TargetField aria-label="Model name" placeholder="Model name" /></Case>
      <Case name="输入框，填错" width={260}><TargetField aria-label="Wrong name" defaultValue="claude opus" error="A model name has no spaces" /></Case>
      <Case name="状态标记" id="states">
        <div className="live-buttons">{STATES.map((state) => <StateMark key={state} state={state} />)}</div>
      </Case>
      <Case name="65 个图标">
        <div className="live-icons">{Object.entries(icons).map(([name, DrawnIcon]) => <DrawnIcon key={name} role="img" aria-label={name} />)}</div>
      </Case>
    </Part>
  );
}

export function LoaderPart() {
  return (
    <Part id="loader" name="加载 loader" about="读取和保存时用。系统设了减少动态效果就停住。">
      <Case name="整页，28" id="loader-page" width={240}><div className="live-view" style={{ height: "8rem" }}><Loader size="page" /></div></Case>
      <Case name="按钮里，20" id="loader-button"><Loader size="button" /></Case>
      <Case name="行首，16" id="loader-mark"><Loader /></Case>
    </Part>
  );
}

function RowActions({ name }: { name: string }) {
  return (
    <>
      <TargetIconButton quiet aria-label={`Pin ${name}`}><Pin /></TargetIconButton>
      <Menu trigger={<TargetIconButton aria-label={`More for ${name}`}><MoreHorizontal /></TargetIconButton>}>
        <MenuItem name="Open info" onSelect={nothing} />
        <MenuItem name="Archive" onSelect={nothing} />
      </Menu>
    </>
  );
}

export function RowPart() {
  const [selected, setSelected] = useState("星桥支付");
  const [open, setOpen] = useState(true);
  const line = (name: string, state?: TargetState) => (
    <Row key={name} rail name={name} {...(state ? { state } : {})} selected={selected === name} onClick={() => setSelected(name)} actions={<RowActions name={name} />} />
  );
  return (
    <Part id="row" name="列表行 row" about="点一行选中它；指针移上去或用 Tab 走到，行尾出按钮，名字不动。">
      <Case name="左栏" id="row-rail" width={248}>
        <div className="live-rail">
          <Row rail icon={icons.Bell} name="Router" end={<Badge count={3} aria-label="3 need you" />} selected={selected === "Router"} onClick={() => setSelected("Router")} />
          <GroupTitle name="Pinned" icon={Pin} />
          {line("星桥支付", "working")}
          {line("个人博客")}
          <GroupTitle name="MacBook Pro" icon={Monitor} open={open} onToggle={() => setOpen(!open)} action={<TargetIconButton aria-label="New project manager"><Plus /></TargetIconButton>} />
          {open && [line("论文排版模板"), line("家庭影音库", "needsYou"), line("播客剪辑工具", "working"), line("行情抓取", "error"), line(LONG_NAME)]}
          <GroupTitle name="Tokyo Mini" icon={Monitor} end="Offline" open={false} onToggle={nothing} />
        </div>
      </Case>
      <Case name="右栏" id="row-work" width={351}>
        <GroupTitle flush name="Needs you" />
        <Row state="needsYou" name="上游失败缓存设多久" onClick={nothing} />
        <GroupTitle name="In progress" />
        <Row state="working" name="按厂商拆分额度窗口" end="2/5" onClick={nothing} />
        <Row state="working" name="修复回调重复扣款" onClick={nothing} />
        <Row state="error" name="排查探活超时" onClick={nothing} />
        <GroupTitle name="Done" onOpen={nothing} />
        <Row name="Webhook 验签加固" onClick={nothing} />
        <Row state="done" over name="读配置，按厂商分组" />
        <Row state="notDone" name="补故障切换测试" />
      </Case>
      <Case name="其他情况" width={280}>
        <Force as="hover" on=".t-row, .t-row-main"><Row name="指针经过" end="2/5" onClick={nothing} actions={<RowActions name="hover" />} /></Force>
        <Force as="active" on=".t-row-main"><Row name="按下" onClick={nothing} /></Force>
        <Row name="选中" selected onClick={nothing} />
        <Force as="focus-visible" on=".t-row-main"><Row name="键盘焦点" onClick={nothing} /></Force>
        <Row name="不能点" end="Offline" disabled onClick={nothing} />
        <Row icon={FileText} name={`${LONG_NAME}.md`} end="14:32" onClick={nothing} />
      </Case>
    </Part>
  );
}

const COMMANDS: readonly CommandItem[] = ["/hub:worker", "/review", "/release-notes", "/changelog"].map((name) => ({ id: name, name }));
const FILES: readonly CommandItem[] = ["docs/限流方案.md", "src/gateway/limiter.ts", "src/gateway/limiter.test.ts"].map((name) => ({ id: name, name, icon: FileText }));

function Commands() {
  const [text, setText] = useState("/");
  const [active, setActive] = useState<string | null>(COMMANDS[0]!.id);
  const found = COMMANDS.filter((item) => item.name.startsWith(text));
  const open = text.startsWith("/") && !COMMANDS.some((item) => item.name === text);
  const marked = found.some((item) => item.id === active) ? active : (found[0]?.id ?? null);
  const pick = (id: string) => setText(id);
  return (
    <div style={{ display: "grid", gap: "0.5rem" }}>
      <div style={{ minHeight: "11.25rem", alignContent: "end" }}>
        {open && <CommandList id="commands" label="Commands" items={found} active={marked} onActive={setActive} onPick={pick} />}
      </div>
      <TargetField
        aria-label="Message"
        value={text}
        placeholder="Type /"
        {...(open ? commandListProps("commands", marked) : {})}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          const to = moveCommand(found, marked, event.key);
          if (to !== null) {
            event.preventDefault();
            setActive(to);
          } else if (event.key === "Enter" && marked !== null) pick(marked);
          else if (event.key === "Escape") setText("");
        }}
      />
    </div>
  );
}

export function MenuPart() {
  const [computer, setComputer] = useState("MacBook Pro");
  return (
    <Part id="menu" name="菜单 menu" about="点开后用方向键走，Enter 选，Esc 关，焦点回到按钮。/ 和 @ 的列表打开时，焦点一直留在输入框。">
      <Case name="选一个，有不能选的" id="menu-choice">
        <Menu className="live-menu-240" trigger={<Chip icon={Monitor}>{computer}</Chip>}>
          {["MacBook Pro", "Studio Mac"].map((name) => <MenuChoice key={name} name={name} checked={computer === name} onSelect={() => setComputer(name)} />)}
          <MenuChoice name="Tokyo Mini" end="Offline" checked={false} disabled onSelect={nothing} />
        </Menu>
      </Case>
      <Case name="做一件事" id="menu-actions">
        <Menu trigger={<TargetIconButton aria-label="More"><MoreHorizontal /></TargetIconButton>}>
          {["Pin", "Open info", "Rename"].map((name) => <MenuItem key={name} name={name} onSelect={nothing} />)}
          <MenuLine />
          <MenuItem name={LONG_NAME} onSelect={nothing} />
        </Menu>
      </Case>
      <Case name="试着打字：/re，再按上下键" width={420}><Commands /></Case>
      <Case name="文件" id="menu-files" width={680}><CommandList label="Files" items={FILES} active={FILES[1]!.id} onActive={nothing} onPick={nothing} /></Case>
      <Case name="没有结果" id="menu-none" width={420}><CommandList label="Commands without a match" items={[]} active={null} onActive={nothing} onPick={nothing} /></Case>
    </Part>
  );
}

export function ChipAndBadgeParts() {
  return (
    <>
      <Part id="chip" name="选项胶囊 chip" about="放在新建窗口下面，点了打开菜单、选模型或选文件夹。">
        <Case name="平时" id="chip-rest"><div className="live-buttons"><Chip icon={Monitor}>MacBook Pro</Chip><Chip icon={Folder}>pay-gateway</Chip><Chip>Opus High</Chip></div></Case>
        <Case name="指针经过"><Force as="hover" on="button"><Chip icon={Monitor}>MacBook Pro</Chip></Force></Case>
        <Case name="按下"><Force as="active" on="button"><Chip icon={Monitor}>MacBook Pro</Chip></Force></Case>
        <Case name="打开着" id="chip-open"><Chip icon={Monitor} aria-expanded>MacBook Pro</Chip></Case>
        <Case name="键盘焦点"><Force as="focus-visible" on="button"><Chip icon={Monitor}>MacBook Pro</Chip></Force></Case>
        <Case name="不能点" id="chip-off"><Chip icon={Monitor} disabled>MacBook Pro</Chip></Case>
        <Case name="字很长" width={220}><Chip icon={Folder}>{LONG_NAME}</Chip></Case>
      </Part>
      <Part id="badge" name="数字徽标 badge" about="只数等你的事。0 不显示，超过 99 写 99+。">
        <Case name="3" id="badge"><Badge count={3} /></Case>
        <Case name="12"><Badge count={12} /></Case>
        <Case name="128"><Badge count={128} /></Case>
      </Part>
    </>
  );
}

