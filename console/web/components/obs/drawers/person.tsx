import { ObsDrawer } from "../drawer";
import { PreviewPlaceholder } from "../placeholder";

export function PersonDrawer(_props: { value: string }) {
  return <ObsDrawer title="Person"><PreviewPlaceholder name="The person drawer" drawer /></ObsDrawer>;
}
