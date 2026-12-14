import { VERSION } from './metrics';
import { openApiFrom } from './apidocs';

/** The OpenAPI 3.0 description of the team API, served without sign-in so tools can discover it. Made from the same list as the in-app reference. */
export const openApiSpec = (publicUrl: string) => openApiFrom(VERSION, publicUrl);
