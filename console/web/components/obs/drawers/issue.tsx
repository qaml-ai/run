import { ObsDrawer } from "../drawer";
import { PreviewPlaceholder } from "../placeholder";

export function IssueDrawer(_props: { value: string }) {
  return <ObsDrawer title="Issue"><PreviewPlaceholder name="Issue" /></ObsDrawer>;
}
