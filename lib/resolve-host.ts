type Machine = { id: string; name: string };

export type HostResolution = { kind: "found"; hostId: string } | { kind: "error"; message: string };

const describe = (machines: readonly Machine[]) =>
  machines.length === 0 ? "none" : machines.map(machine => `${machine.name} (${machine.id})`).join(", ");

export function resolveHost(machines: readonly Machine[], idOrName: string): HostResolution {
  const wanted = idOrName.trim();
  const byId = machines.find(machine => machine.id === wanted);
  if (byId) return { kind: "found", hostId: byId.id };
  const byName = machines.filter(machine => machine.name === wanted);
  if (byName.length === 1) return { kind: "found", hostId: byName[0]!.id };
  return {
    kind: "error",
    message: byName.length > 1
      ? `Machine name '${wanted}' is ambiguous. Matches: ${describe(byName)}.`
      : `Machine '${wanted}' was not found. Available machines: ${describe(machines)}.`,
  };
}
