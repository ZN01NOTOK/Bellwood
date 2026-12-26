import type { TaskGraph } from "../../../../shared/index.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Menu, MenuItem } from "../../../ui/menu.tsx";
import { Row } from "../../../ui/row.tsx";
import { MoreHorizontal } from "../../../ui/target-icons.ts";
import { graphFact } from "./graph-steps.ts";
import { CancelGraph } from "./GraphQuestions.tsx";
import { useGraphCancel } from "./use-graph-change.ts";

export function ActiveGraph({ graph, online, deviceName, onOpen }: {
  graph: TaskGraph;
  online: boolean;
  deviceName: string;
  onOpen: (() => void) | undefined;
}) {
  const cancel = useGraphCancel(graph, online, deviceName);
  const { state, end } = graphFact(graph);
  return (
    <>
      <Row name={graph.title} state={state} end={end} onClick={onOpen} actions={cancel.offered && (
        <Menu align="end" trigger={<TargetIconButton ref={cancel.trigger} aria-label={`More actions for ${graph.title}`}><MoreHorizontal /></TargetIconButton>}>
          <MenuItem name="Cancel graph…" onSelect={cancel.ask} />
        </Menu>
      )} />
      <CancelGraph graph={graph} question={cancel.question} />
    </>
  );
}
