import type { MessageResponse, ReactionSummary } from '../../generated/models';

// Summaries include at most five reactors per emoji. Keep unsampled reactions in the total.
export function visibleReactions(reactions: ReactionSummary[], blocked?: ReadonlySet<number>) {
  if (!blocked?.size) return reactions;
  return reactions.flatMap((reaction) => {
    const sample = reaction.reactors;
    if (!sample?.some(({ uid }) => blocked.has(uid))) return [reaction];
    const reactors = sample.filter(({ uid }) => !blocked.has(uid));
    const count = reaction.count - (sample.length - reactors.length);
    return count > 0 ? [{ ...reaction, count, reactors }] : [];
  });
}

export function preserveReactionOwnership(current: ReactionSummary[], incoming: ReactionSummary[]) {
  return incoming.map((reaction) => {
    const previous = current.find((item) => item.emoji === reaction.emoji);
    return reaction.reactedByMe == null && previous?.reactedByMe != null
      ? { ...reaction, reactedByMe: previous.reactedByMe }
      : reaction;
  });
}

export function exceedsReactionLimit(message: MessageResponse, emoji: string) {
  const existing = message.reactions.find((reaction) => reaction.emoji === emoji);
  return (
    !existing?.reactedByMe &&
    (message.reactions.filter((reaction) => reaction.reactedByMe).length >= 5 ||
      (message.reactions.length >= 50 && !existing))
  );
}
