import { useState, type ReactNode } from "react";
import { TargetButton } from "../../../src/web/ui/button.tsx";
import { Empty, EndBar, LoadFailed } from "../../../src/web/ui/empty.tsx";
import { Question } from "../../../src/web/ui/question.tsx";
import { PermissionStrip, Strip } from "../../../src/web/ui/strip.tsx";
import { Bell, Check, PanelRight } from "../../../src/web/ui/target-icons.ts";
import { Toast, ToastPlace } from "../../../src/web/ui/toast.tsx";
import { ASK, LONG_NAME } from "./data.ts";
import { Case, Force, Part } from "./shell.tsx";

const nothing = () => {};

/** Only what the strip and the question sit on. The real message box is a part of its own. */
function Box({ children, placeholder = "Message 星桥支付" }: { children?: ReactNode; placeholder?: string }) {
  return <div className="live-box">{children}<textarea aria-label="Message" placeholder={placeholder} /></div>;
}

function RetryStrip() {
  const [state, setState] = useState<"failed" | "busy" | "closed">("failed");
  if (state === "closed") return <Box><div style={{ padding: "0.75rem" }}><TargetButton size="small" onClick={() => setState("failed")}>再出一次错</TargetButton></div></Box>;
  const retry = () => {
    setState("busy");
    setTimeout(() => setState("failed"), 1500);
  };
  return (
    <Box>
      <Strip action={{ label: "Try again", onClick: retry, busy: state === "busy" }} onDismiss={() => setState("closed")}>Not sent, MacBook Pro didn’t answer</Strip>
    </Box>
  );
}

function Permission() {
  const [at, setAt] = useState(1);
  const [picked, setPicked] = useState("");
  return (
    <Box>
      <PermissionStrip
        id={`permission-${at}`}
        deny={{ label: "Deny", onClick: () => setPicked("Deny") }}
        allow={{ label: "Allow", onClick: () => setPicked("Allow"), busy: picked === "Allow" }}
      >
        Let it control Safari for this run?
      </PermissionStrip>
      {picked !== "" && <div style={{ padding: "0.75rem" }}><TargetButton size="small" onClick={() => { setPicked(""); setAt(at + 1); }}>再问一次</TargetButton></div>}
    </Box>
  );
}

export function StripPart() {
  return (
    <Part id="strip" name="错误条和权限条 strip" about="点 Try again 会转一会儿再失败；权限条刚出现的半秒内点了没反应，是防误点。">
      <Case name="出错，能重试" width={680}><RetryStrip /></Case>
      <Case name="出错，换一个服务商" id="strip-error" width={680}>
        <Box><Strip action={{ label: "Use Claude Code", onClick: nothing }} onDismiss={nothing}>Codex is out of quota until 15:05</Strip></Box>
      </Case>
      <Case name="要权限" id="strip-permission" width={680}><Permission /></Case>
      <Case name="只有一个按钮" id="strip-step" width={680}>
        <Box><PermissionStrip id="step" allow={{ label: "Done", onClick: nothing }}>Tell me when you’re signed in</PermissionStrip></Box>
      </Case>
      <Case name="字很长" width={680}>
        <Box><Strip action={{ label: "Choose again", onClick: nothing }} onDismiss={nothing}>{`Not sent, ${LONG_NAME}/docs/退款规则-第三版-最终.md was moved or deleted while MacBook Pro was reading it`}</Strip></Box>
      </Case>
      <Case name="窄的地方，按钮换行" id="strip-narrow" width={366}>
        <Box><Strip action={{ label: "Use Claude Code", onClick: nothing }} onDismiss={nothing}>Codex is out of quota until 15:05</Strip></Box>
      </Case>
      <Case name="窄的地方，放得下就不换" width={366}>
        <Box><Strip action={{ label: "Try again", onClick: nothing }} onDismiss={nothing}>Couldn’t stop it</Strip></Box>
      </Case>
    </Part>
  );
}

function DoneToast() {
  const [shown, setShown] = useState(false);
  return (
    <div className="live-view" style={{ height: "7rem", padding: "4rem 1rem 1rem" }}>
      {shown && <ToastPlace><Toast kind="done" onDismiss={() => setShown(false)}>Link copied</Toast></ToastPlace>}
      <TargetButton size="small" onClick={() => setShown(true)}>Copy link</TargetButton>
    </div>
  );
}

export function ToastPart() {
  return (
    <Part id="toast" name="轻提示 toast" about="失败的一直留着，成功的 4 秒后自己走，指针停在上面就不走。">
      <Case name="失败" id="toast-error"><Toast kind="error" action={{ label: "Try again", onClick: nothing }} onDismiss={nothing}>Couldn’t pin 星桥支付</Toast></Case>
      <Case name="重试中"><Toast kind="error" action={{ label: "Try again", onClick: nothing, busy: true }} onDismiss={nothing}>Couldn’t pin 星桥支付</Toast></Case>
      <Case name="正在重连" id="toast-busy"><Toast kind="busy">Reconnecting</Toast></Case>
      <Case name="点一下试试" width={360}><DoneToast /></Case>
      <Case name="字很长" width={360}><Toast kind="error" action={{ label: "Try again", onClick: nothing }} onDismiss={nothing}>{`Couldn’t pin ${LONG_NAME}`}</Toast></Case>
    </Part>
  );
}

function LiveQuestion() {
  const [state, setState] = useState<"open" | "sending" | "failed" | "folded" | "elsewhere" | "gone">("open");
  const [round, setRound] = useState(1);
  const [answer, setAnswer] = useState("");
  const [opened, setOpened] = useState(false);
  const send = (next: string) => {
    setAnswer(next);
    setState("sending");
    setTimeout(() => setState("failed"), 1500);
  };
  const reset = () => {
    setRound(round + 1);
    setState("open");
  };
  return (
    <div style={{ display: "grid", gap: "0.75rem" }}>
      <div className="live-buttons">
        <TargetButton size="small" onClick={() => { setOpened(false); reset(); }}>来一个新提问</TargetButton>
        <TargetButton size="small" off={state !== "folded"} onClick={() => { setOpened(true); setState("open"); }}>从 Work 里再打开</TargetButton>
        <TargetButton size="small" off={state !== "open"} onClick={() => setState("elsewhere")}>在别处答掉</TargetButton>
      </div>
      <Box placeholder={state === "open" ? "Or type an answer" : "Message 星桥支付"}>
        {state !== "folded" && state !== "gone" && (
          <Question
            id={`live-${round}`}
            text={ASK.text}
            answers={ASK.answers}
            recommended={ASK.answers[0]}
            onAnswer={send}
            sending={state === "sending" ? answer : null}
            error={state === "failed" ? "Not sent, MacBook Pro didn’t answer" : null}
            onRetry={() => send(answer)}
            onDismissError={() => setState("open")}
            onFold={() => setState("folded")}
            answeredElsewhere={state === "elsewhere"}
            onGone={() => setState("gone")}
            takeFocus={opened}
          />
        )}
      </Box>
    </div>
  );
}

function PagedQuestion() {
  const [at, setAt] = useState(1);
  const texts = [ASK.text, "没有定位的照片放哪里？"];
  return <Box placeholder="Or type an answer"><Question id={`page-${at}`} text={texts[at - 1]!} answers={at === 1 ? ASK.answers : ["单独放一个文件夹", "按拍摄日期放"]} onAnswer={nothing} onFold={nothing} pages={{ at, of: 2, onGo: setAt }} /></Box>;
}

export function QuestionPart() {
  return (
    <Part id="question" name="提问 question" about="刚出现的半秒内点了没反应；答案发出后会失败一次，可以重试；× 和 Esc 只是收起。">
      <Case name="点着试" width={680}><LiveQuestion /></Case>
      <Case name="平时" id="question" width={680}><Box placeholder="Or type an answer"><Question id="rest" text={ASK.text} answers={ASK.answers} onAnswer={nothing} onFold={nothing} /></Box></Case>
      <Case name="还有别的问题" id="question-pages" width={680}><PagedQuestion /></Case>
      <Case name="正在发" width={680}><Box><Question id="sending" text={ASK.text} answers={ASK.answers} sending={ASK.answers[0]} onAnswer={nothing} onFold={nothing} /></Box></Case>
      <Case name="指针经过一行，有推荐的答案" width={680}>
        <Box>
          <Force as="hover" on=".t-answer:first-child"><Question id="hover" text={ASK.text} answers={ASK.answers} recommended={ASK.answers[0]} onAnswer={nothing} onFold={nothing} /></Force>
        </Box>
      </Case>
      <Case name="很长：最高占窗口 45%，答案在里面滚，× 不动" width={420}>
        <Box>
          <Question
            id="long"
            text="上游失败以后，这个结果要缓存多久？现在是 10 分钟，网络抖一下就会长时间挡住后面的重试，用户会一直看到付款失败。"
            answers={["缩短到 60 秒，抖动过去就能马上重试，代价是上游真的挂掉时请求会多一些", "保持 10 分钟，先不动，等下周压测完再看", "按错误类型分开：超时缓存 30 秒，明确拒绝缓存 10 分钟", "完全不缓存失败结果", "交给上游返回的时间决定"]}
            onAnswer={nothing}
            onFold={nothing}
          />
        </Box>
      </Case>
      <Case name="Router 里的卡片，没有 ×" id="question-card" width={680}>
        <Question place="card" id="card" text="失败结果缓存多久？现在是 10 分钟，抖动以后会长时间挡住重试。" answers={ASK.answers} onAnswer={nothing} />
      </Case>
    </Part>
  );
}

export function EmptyPart() {
  return (
    <Part id="empty" name="空、读不出来、不能写 empty" about="空的时候只有一个小图标和几个字；读不出来的放正中，带 Try again。">
      <Case name="空" id="empty" width={351}><div className="live-view" style={{ height: "15rem" }}><Empty icon={PanelRight}>Nothing running</Empty></div></Case>
      <Case name="全部处理完" width={351}><div className="live-view" style={{ height: "15rem" }}><Empty icon={Check}>All clear</Empty></div></Case>
      <Case name="空，有一件事可做" width={351}><div className="live-view" style={{ height: "15rem" }}><Empty icon={Bell} action={{ label: "Open Settings", onClick: nothing }}>Notifications are off in iOS Settings</Empty></div></Case>
      <Case name="读不出来" id="empty-failed" width={351}><div className="live-view" style={{ height: "15rem" }}><LoadFailed onRetry={nothing}>Can’t load work from MacBook Pro</LoadFailed></div></Case>
      <Case name="正在重试" width={351}><div className="live-view" style={{ height: "15rem" }}><LoadFailed busy onRetry={nothing}>Can’t load work from MacBook Pro</LoadFailed></div></Case>
      <Case name="代替输入框" id="end-bar" width={680}><EndBar>Studio Mac is offline, last seen 2h ago</EndBar></Case>
      <Case name="代替输入框，有一个按钮" id="end-bar-action" width={335}><EndBar action={{ label: "View", onClick: nothing }}>Reported 14:32</EndBar></Case>
      <Case name="代替输入框，问一句" width={336}><EndBar stops out={{ label: "Cancel", onClick: nothing }} action={{ label: "End", onClick: nothing }}>End this shell to switch folders?</EndBar></Case>
      <Case name="字很长" width={351}><div className="live-view" style={{ height: "15rem" }}><LoadFailed onRetry={nothing}>{`Can’t open ${LONG_NAME}`}</LoadFailed></div></Case>
    </Part>
  );
}
