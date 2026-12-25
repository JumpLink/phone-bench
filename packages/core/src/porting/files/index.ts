import { InstallError } from '../../systems/errors.js';
import { isErofs, readErofs } from './erofs.js';
import { isExt4, readExt4 } from './ext4.js';
import { isFat, readFat } from './fat.js';
import type { DriverFile, ImageSource } from './image.js';
import { isTar, readTar } from './tar.js';

export type { DriverFile, ImageSource } from './image.js';
export { LARGEST_TOTAL } from './image.js';

/** The files in an image of drivers or in a tar, in no order. */
export function readDriverFiles(image: ImageSource): DriverFile[] {
    if (isErofs(image)) return readErofs(image);
    if (isExt4(image)) return readExt4(image);
    if (isTar(image)) return readTar(image);
    if (isFat(image)) return readFat(image);
    throw new InstallError('this image has a form the bench cannot read');
}
