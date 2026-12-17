import { ObsDrawer } from "../drawer";
import { PreviewPlaceholder } from "../placeholder";

export function GoalDrawer(_props: { value: string }) {
  return <ObsDrawer title="Goal"><PreviewPlaceholder name="The goal drawer" drawer /></ObsDrawer>;
}
