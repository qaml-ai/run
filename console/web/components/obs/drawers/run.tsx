import { ObsDrawer } from "../drawer";
import { PreviewPlaceholder } from "../placeholder";

export function RunDrawer(_props: { value: string }) {
  return <ObsDrawer title="Run"><PreviewPlaceholder name="Run" /></ObsDrawer>;
}
