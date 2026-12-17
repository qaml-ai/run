import { ObsDrawer } from "../drawer";
import { PreviewPlaceholder } from "../placeholder";

export function RunsDrawer(_props: { value: string }) {
  return <ObsDrawer title="Runs"><PreviewPlaceholder name="The runs list" drawer /></ObsDrawer>;
}
