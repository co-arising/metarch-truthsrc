// Standalone common-kernel source lines (Decision contract mirror of
// common-core net.imadz.common). Used when a generated project compiles
// without the common-core JAR: standalone scaffold kernel in scala-domain
// and the mutation/verify gate stub. Keep in sync with common-core
// Decision.scala + CommonTypes.InvariantRule/DecisionInvariantRule.
export const DECISION_KERNEL_LINES = `sealed trait Decision[+Event] extends CborSerializable { def disposition: Disposition; def eventsOrNil: List[Event] }
object Decision {
  final case class Emit[Event](events: List[Event]) extends Decision[Event] { require(events.nonEmpty, "Decision.Emit requires non-empty events"); def disposition: Disposition = Disposition.Applied; def eventsOrNil: List[Event] = events }
  final case class AlreadyApplied(reason: String) extends Decision[Nothing] { def disposition: Disposition = Disposition.AlreadyApplied; def eventsOrNil: List[Nothing] = Nil }
  def fromEvents[Event](events: List[Event], alreadyAppliedReason: String = "already-applied"): Decision[Event] = if (events.isEmpty) AlreadyApplied(alreadyAppliedReason) else Emit(events)
}
sealed trait Disposition extends CborSerializable
object Disposition { case object Applied extends Disposition; case object AlreadyApplied extends Disposition; final case class Rejected(error: CommonTypes.iMadzError) extends Disposition }
final case class CommandMeta(commandId: java.util.UUID, tenantId: String) extends CborSerializable
object CommandMeta { def fresh(tenantId: String): CommandMeta = CommandMeta(java.util.UUID.randomUUID(), tenantId) }`.split('\n');

export const COMMON_TYPES_LINES = [
  'object CommonTypes {',
  '  type Id = java.util.UUID',
  '  final case class iMadzError(code: String, message: String) extends Throwable with CborSerializable',
  '  trait ReadModel',
  '  trait InvariantRule[Event, State, Param] {',
  '    def apply(state: State, param: Param): Either[iMadzError, List[Event]]',
  '    def decide(state: State, param: Param): Either[iMadzError, Decision[Event]] = apply(state, param).map(events => Decision.fromEvents(events))',
  '  }',
  '  trait DecisionInvariantRule[Event, State, Param] extends InvariantRule[Event, State, Param] { override def decide(state: State, param: Param): Either[iMadzError, Decision[Event]]; override def apply(state: State, param: Param): Either[iMadzError, List[Event]] = decide(state, param).map(_.eventsOrNil) }',
  '  trait DomainService',
  '  trait ApplicationService',
  '}',
];
