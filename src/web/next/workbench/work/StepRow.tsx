import type { TaskGraph, TaskNode } from "../../../../shared/index.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Menu, MenuItem } from "../../../ui/menu.tsx";
import { Row } from "../../../ui/row.tsx";
import { MoreHorizontal } from "../../../ui/target-icons.ts";
import { currentWorkerOf, stepFact } from "./graph-steps.ts";
import { SkipStep } from "./GraphQuestions.tsx";
import { useStepSkip } from "./use-graph-change.ts";

/** One step of a running graph. It opens what it waits for or its Worker, and its details when there is neither. */
export function StepRow({ graph, node, online, deviceName, markRow, onOpen, onDetails }: {
  graph: TaskGraph;
  node: TaskNode;
  online: boolean;
  deviceName: string;
  markRow: (node: HTMLElement | null) => void;
  onOpen: (() => void) | undefined;
  onDetails: () => void;
}) {
  const skip = useStepSkip(graph, node, online, deviceName);
  const { state, end } = stepFact(node, graph);
  const id = currentWorkerOf(node);
  return (
    <li ref={markRow}>
      <Row name={id === undefined ? node.title : `#${id} ${node.title}`} state={state} end={end || undefined} onClick={onOpen ?? onDetails} actions={(onOpen || skip.offered) && (
        <Menu align="end" trigger={<TargetIconButton ref={skip.trigger} aria-label={`More actions for ${node.title}`}><MoreHorizontal /></TargetIconButton>}>
          <MenuItem name="Details" onSelect={onDetails} />
          {skip.offered && <MenuItem name="Skip step…" onSelect={skip.ask} />}
        </Menu>
      )} />
      <SkipStep graph={graph} node={node} question={skip.question} />
    </li>
  );
}
