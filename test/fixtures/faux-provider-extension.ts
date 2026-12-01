import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider();
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("read", { path: "note.txt" }), { stopReason: "toolUse" }),
		(context) => {
			const last = context.messages.at(-1);
			const text =
				last?.role === "toolResult"
					? last.content.map((part) => (part.type === "text" ? part.text : "")).join("")
					: "";
			return fauxAssistantMessage(`final: ${text.trim()}`);
		},
	]);
	pi.registerProvider(faux.provider);
}
