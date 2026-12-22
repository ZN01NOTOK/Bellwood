import "./live.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Row } from "../../../src/web/ui/row.tsx";
import { TargetSwitch } from "../../../src/web/ui/switch.tsx";
import { EmptyPart, QuestionPart, StripPart, ToastPart } from "./message-parts.tsx";
import { forceStates } from "./shell.tsx";
import { BaseParts, ChipAndBadgeParts, LoaderPart, MenuPart, RowPart } from "./simple-parts.tsx";
import { ConfirmPart, FormPart, PickerPart } from "./window-parts.tsx";

// The page draws itself again inside the phone frame. The frame has no touch, so its copy is told that it is a phone.
const PHONE = "live-phone";
const PAGE = document.documentElement.outerHTML;
const isPhone = window.name === PHONE;
const PHONE_START = `<script>const real=matchMedia.bind(window);window.matchMedia=(q)=>q.includes("coarse")?{matches:true,media:q,addEventListener(){},removeEventListener(){}}:real(q)</script>`;

const PARTS = [["loader", "加载"], ["row", "列表行"], ["menu", "菜单"], ["chip", "选项胶囊"], ["badge", "数字徽标"], ["strip", "错误条和权限条"], ["toast", "轻提示"], ["question", "提问"], ["confirm", "确认"], ["form", "新建窗口"], ["empty", "空和读不出来"], ["model-picker", "选模型"], ["base", "底座"]] as const;

function setTheme(dark: boolean): void {
  document.documentElement.dataset.uiTheme = dark ? "dark" : "light";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
}

const asksForDark = () => matchMedia("(prefers-color-scheme: dark)").matches;

function AllParts() {
  return <><LoaderPart /><RowPart /><MenuPart /><ChipAndBadgeParts /><StripPart /><ToastPart /><QuestionPart /><ConfirmPart /><FormPart /><EmptyPart /><PickerPart /><BaseParts /></>;
}

function Phone({ dark }: { dark: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const page = useMemo(() => PAGE.replace("<head>", `<head>${PHONE_START}`), []);
  const tell = () => frame.current?.contentWindow?.postMessage({ dark }, "*");
  useEffect(tell);
  return <iframe ref={frame} name={PHONE} title="手机上的零件" className="live-phone" srcDoc={page} onLoad={tell} />;
}

function Live() {
  const [dark, setDark] = useState(asksForDark);
  const [at, setAt] = useState<string>("loader");
  useEffect(() => setTheme(dark), [dark]);
  return (
    <div className="live">
      <nav className="live-side" aria-label="Parts">
        <div className="live-side-top"><span id="dark">深色</span><TargetSwitch aria-labelledby="dark" checked={dark} onCheckedChange={setDark} /></div>
        {[...PARTS, ["phone", "手机"] as const].map(([id, name]) => (
          <Row key={id} rail name={name} selected={at === id} onClick={() => {
            setAt(id);
            document.getElementById(id)?.scrollIntoView();
          }} />
        ))}
      </nav>
      <main className="live-main">
        <AllParts />
        <section id="phone" className="live-part">
          <h2>手机</h2>
          <p>同一页在 390 宽的手机里：行更高，窗口从底下升起，主按钮占满一行。里面也能滚、能点。</p>
          <Phone dark={dark} />
        </section>
      </main>
    </div>
  );
}

function PhoneLive() {
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.source === window.parent) setTheme((event.data as { dark?: unknown }).dark === true);
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);
  return <main className="live-main"><AllParts /></main>;
}

forceStates();
setTheme(asksForDark());
createRoot(document.getElementById("root")!).render(isPhone ? <PhoneLive /> : <Live />);
