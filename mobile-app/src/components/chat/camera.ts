/** Only browsers that can open the camera from a file input know `capture`: phones and tablets, not computers. */
export const cameraAvailable = () => typeof HTMLInputElement !== 'undefined' && 'capture' in HTMLInputElement.prototype;
