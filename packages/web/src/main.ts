// The page's entry point. gjsify bundles it for the browser; the HTML shell
// only names it.

import { mountPage } from './page.js';

const root = document.getElementById('app');
if (root === null) throw new Error('the page has no #app element');
mountPage(root);
