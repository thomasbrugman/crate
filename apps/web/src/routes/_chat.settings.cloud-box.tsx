import { createFileRoute } from "@tanstack/react-router";

import { CloudBoxSettingsPanel } from "../components/settings/CloudBoxSettings";

export const Route = createFileRoute("/_chat/settings/cloud-box")({
  component: CloudBoxSettingsPanel,
});
