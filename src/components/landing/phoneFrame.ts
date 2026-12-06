/**
 * The hand-held phone photo shared by the landing hero and the story section.
 *
 * SCREEN_BOX is the phone's screen inside /landing/hand-phone.webp, as a share of the image, so
 * HTML screens can be laid over it. Both values were measured on the generated image: replace the
 * image and they must be measured again, together.
 */
export const HAND_PHONE_SRC = "/landing/hand-phone.webp";
export const HAND_PHONE_WIDTH = 1100;
export const HAND_PHONE_HEIGHT = 1470;

export const SCREEN_BOX = { left: "26.3%", top: "9.1%", width: "48.4%", height: "78.1%" } as const;
