type Evidence = {state: "launched" | "confirmed" | "unknown" | "mismatch", model: string | null}
const admissible = (row: Evidence, strict: boolean) =>
  !!row.model && (row.state === "confirmed" || (!strict && row.state === "launched"))
if (admissible({state:"launched",model:"test"}, true)) throw Error("launch is not session confirmation")
if (!admissible({state:"confirmed",model:"test"}, true)) throw Error("session")
