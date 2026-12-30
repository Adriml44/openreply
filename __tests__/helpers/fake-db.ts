/** The few Prisma calls the worker, the sweep and the waiting room make, in memory. */
type Row = Record<string, unknown>;

export const logs: Row[] = [];
export const campaigns: Row[] = [];

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    if (key === "OR") return (wanted as Row[]).some((option) => matches(row, option));
    if (key === "automationId_commentId") return matches(row, wanted as Row);
    if (key === "instagramAccount") return true; // a single account in these tests
    const value = row[key] ?? null;
    if (wanted === null || typeof wanted !== "object") return value === wanted;
    return Object.entries(wanted as Row).every(([op, x]) => {
      if (op === "not") return value !== x;
      if (op === "in") return (x as unknown[]).includes(value);
      if (op === "gte") return (value as Date) >= (x as Date);
      throw new Error(`Filter not supported by the stand-in: ${op}`);
    });
  });
}
const find = async ({ where }: { where: Row }) => logs.find((row) => matches(row, where)) ?? null;
function change(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    const by = (value as { increment?: number } | null)?.increment;
    row[key] = by ? Number(row[key]) + by : value;
  }
}

export const prisma = {
  automation: { findMany: async () => campaigns.filter((campaign) => campaign.isActive) },
  dmLog: {
    findUnique: find,
    findFirst: find,
    findMany: async ({ where }: { where: Row }) => logs.filter((row) => matches(row, where)),
    create: async ({ data }: { data: Row }) =>
      void logs.push({ attempts: 0, publicReplySentAt: null, createdAt: new Date(), ...data }),
    update: async ({ where, data }: { where: Row; data: Row }) => change((await find({ where }))!, data),
    updateMany: async ({ where, data }: { where: Row; data: Row }) =>
      logs.filter((row) => matches(row, where)).forEach((row) => change(row, data)),
  },
  instagramAccount: { findUnique: async () => ({ workspaceId: "ws" }) },
  operationalEvent: { create: async () => ({}) },
};
