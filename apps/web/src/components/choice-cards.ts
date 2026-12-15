/**
 * Layout of a row of radio cards ("Who can reach it", the deploy source, public access prevention).
 * The columns follow the width of the card group's own container, not the window: the same picker
 * sits on a full page, in half a form row and in a side sheet, and its labels must fit in each.
 * Put `CHOICE_CARDS_CONTAINER` on the fieldset and the grid class on the element holding the cards.
 * Below the container width the cards stack, one per line. The grid classes hold no gap: `cn` does
 * not merge classes, so each picker adds its own (`gap-2`, `gap-3`) and never two.
 */
export const CHOICE_CARDS_CONTAINER = '@container';

/** Two cards side by side from a 28rem wide container. */
export const CHOICE_CARDS_GRID_2 = 'grid @md:grid-cols-2';

/** Three cards side by side from a 36rem wide container (each card then fits "Authenticated"). */
export const CHOICE_CARDS_GRID_3 = 'grid @xl:grid-cols-3';

/** On a card's title: a word longer than the card wraps instead of running into the next card. */
export const CHOICE_CARD_TITLE = 'block break-words font-medium';
