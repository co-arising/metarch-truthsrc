// Saga reconciliation projection: the generated handler extracts the
// declared business columns from every reconcileOn (expects) event,
// so those event fields are consumed even when the fold itself only
// removes a reservation by transactionId.
const PHASES = ['prepare', 'confirm', 'cancel'];

function reconciliationConsumedFields(structures) {
  const consumed = [];
  for (const saga of structures.sagas ?? []) {
    const roots = (saga.reconciliation?.columns ?? [])
      .map(col => String(col.from ?? col.name ?? '').split('.')[0])
      .filter(Boolean);
    if (roots.length === 0) continue;
    for (const part of saga.participants ?? []) {
      if (!part.aggregate) continue;
      const events = PHASES.flatMap(phase => part[phase]?.expects ?? []);
      for (const evName of events) {
        for (const root of roots) consumed.push(`${part.aggregate}.${evName}.${root}`);
      }
    }
  }
  return consumed;
}

export function collectSagaReconciliationConsumers(structures, state) {
  for (const field of reconciliationConsumedFields(structures)) {
    state.consumedEventFields.add(field);
  }
}
