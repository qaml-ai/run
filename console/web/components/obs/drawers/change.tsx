import { ObsDrawer } from "../drawer";
import { PreviewPlaceholder } from "../placeholder";

/** PR 5 (Agents): what changed between two versions of an agent. The value is `<agent>:<config hash>`. */
export function ChangeDrawer(_props: { value: string }) {
  return <ObsDrawer title="What changed"><PreviewPlaceholder name="What changed" drawer /></ObsDrawer>;
}
