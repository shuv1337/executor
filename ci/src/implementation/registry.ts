import { Effect } from "effect";
import type { ProductId } from "../contracts/products.ts";
import type { Recipe } from "./recipe.ts";
import { cliRecipes, launcherRecipe } from "./recipes/cli.ts";
import { desktopRecipes } from "./recipes/desktop.ts";
import {
  appsFrameworkRecipe,
  appsVendorSetsRecipe,
  desktopShellRecipe,
  localWebRecipe,
  runtimeJsRecipe,
  viewerRecipe,
} from "./recipes/js.ts";
import { launcherStubRecipe } from "./recipes/stub.ts";
import { collectorRecipes } from "./recipes/collector.ts";
import { bunRuntimeSource, nativeRecipes, readNativePins } from "./recipes/natives.ts";
import { selfhostRecipes } from "./recipes/selfhost.ts";
import { gitSourcesRecipe } from "./recipes/sources.ts";
import { macRecipes } from "./recipes/macos.ts";

export const allRecipes = (root: string, stockBun = false) =>
  Effect.gen(function* () {
    const bun = yield* bunRuntimeSource(root, stockBun);
    const pins = yield* readNativePins(root);
    const recipes: ReadonlyArray<Recipe> = [
      appsFrameworkRecipe,
      appsVendorSetsRecipe,
      viewerRecipe,
      localWebRecipe,
      runtimeJsRecipe,
      desktopShellRecipe,
      launcherStubRecipe,
      ...nativeRecipes(pins, bun),
      ...collectorRecipes,
      ...cliRecipes(stockBun),
      launcherRecipe(stockBun),
      ...desktopRecipes,
      gitSourcesRecipe(pins),
      ...selfhostRecipes,
      ...macRecipes(stockBun),
    ];
    const byId = new Map<ProductId, Recipe>();
    for (const recipe of recipes) {
      if (byId.has(recipe.id)) return yield* Effect.die(new Error(`${recipe.id} is defined twice`));
      byId.set(recipe.id, recipe);
    }
    return byId;
  });
