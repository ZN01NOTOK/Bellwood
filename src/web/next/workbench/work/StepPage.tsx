import type { TaskNode, TaskNodeKey } from "../../../../shared/index.ts";
import { TargetSettingsRow } from "../../../components/SettingsList.tsx";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Empty } from "../../../ui/empty.tsx";
import { Menu, MenuItem } from "../../../ui/menu.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { MoreHorizontal } from "../../../ui/target-icons.ts";
import { useWorkPlace } from "../../../useWorkAnchor.ts";
import { boundWorkerIdsOfNode } from "../../../work-panel-model.ts";
import { slotQueueTextOf } from "../../../work-status.ts";
import type { RunningProps } from "./GraphPage.tsx";
import { currentWorkerOf, stepFact, stepLabel, stepsOf, useStepWorkers } from "./graph-steps.ts";
import { SkipStep } from "./GraphQuestions.tsx";
import { useNeedsYou } from "./needs-you.ts";
import { useStepSkip } from "./use-graph-change.ts";
import { activeFact, workerName } from "./work-rows.ts";

/** What stands behind one step: its state, who worked on it, and the steps around it. */
export function StepPage({ access, graph, node, workers, deviceName, onOpenCard, onNeedWorkers, onOpenWorker, onBack, onClose }: RunningProps & { node: TaskNode }) {
  const { online } = access;
  const needs = useNeedsYou(access.pmId, online ? onOpenCard : undefined);
  const { workerByKey, openerOf } = useStepWorkers({
    ids: boundWorkerIdsOfNode(node), workers, onOpenWorker, scopeKey: access.pageId, lookup: online ? onNeedWorkers : undefined,
  });
  const skip = useStepSkip(graph, node, online, deviceName);
  const { bodyRef, rowRef } = useWorkPlace(access, true);
  if (needs.denied) return <TargetPanel title="Work" hideHeading onClose={onClose}><Empty>Work isn’t available</Empty></TargetPanel>;

  const current = currentWorkerOf(node);
  const earlier = boundWorkerIdsOfNode(node).slice(0, -1).toReversed();
  const queue = node.status === "pending" ? slotQueueTextOf(node) : null;
  const need = needs.lineOf(node);
  const linked = (keys: readonly TaskNodeKey[]) => stepsOf(graph).filter(({ key }) => keys.includes(key));
  const around = [
    { name: "Depends on", steps: linked(graph.edges.flatMap(({ fromKey, toKey }) => (toKey === node.key ? fromKey : []))) },
    { name: "Needed by", steps: linked(graph.edges.flatMap(({ fromKey, toKey }) => (fromKey === node.key ? toKey : []))) },
  ];
  const { state } = stepFact(node, graph);
  return (
    <>
      <TargetPanel title={node.title} {...(state && { state })} bodyRef={bodyRef} onBack={onBack} onClose={onClose} actions={skip.offered && (
        <Menu align="end" trigger={<TargetIconButton ref={skip.trigger} aria-label="More"><MoreHorizontal /></TargetIconButton>}>
          <MenuItem name="Skip step…" onSelect={skip.ask} />
        </Menu>
      )}>
        <TargetSettingsRow label="Status" value={stepLabel(node, graph)} />
        {need && <div ref={rowRef("question")}><TargetSettingsRow label="Question" value={need.name} onOpen={need.open} /></div>}
        {current !== undefined && (
          <div ref={rowRef(`worker:${current}`)}><TargetSettingsRow label="Worker" value={workerName(current, workerByKey.get(current)?.title)} onOpen={openerOf(current)} /></div>
        )}
        {queue !== null && (
          <section aria-label="Queue">
            <GroupTitle name="Queue" />
            <p className="px-3 wrap-anywhere">{queue}</p>
          </section>
        )}
        {around.map(({ name, steps }) => steps.length > 0 && (
          <section key={name} aria-label={name}>
            <GroupTitle name={name} end={String(steps.length)} />
            <ul>
              {steps.map((step) => {
                const fact = stepFact(step, graph);
                return (
                  <li key={step.key} ref={rowRef(`${name}:${step.key}`)}>
                    <Row name={step.title} state={fact.state} end={fact.end || undefined}
                      onClick={() => access.open({ view: "step", graphId: graph.id, title: graph.title, nodeKey: step.key })} />
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {earlier.length > 0 && (
          <section aria-label="Earlier Workers">
            <GroupTitle name="Earlier Workers" end={String(earlier.length)} />
            <ul>
              {earlier.map((id) => {
                const worker = workerByKey.get(id);
                const fact = worker && !worker.ended ? activeFact(null, worker) : { state: undefined, end: worker ? "Ended" : "" };
                return (
                  <li key={id} ref={rowRef(`worker:${id}`)}>
                    <Row name={workerName(id, worker?.title)} state={fact.state} end={fact.end || undefined} onClick={openerOf(id)} />
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </TargetPanel>
      <SkipStep graph={graph} node={node} question={skip.question} />
    </>
  );
}
