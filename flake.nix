{
  description = "Serverless-first Nix Meta-CI with Hydra and Tangled Spindle facades";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems =
        f: nixpkgs.lib.genAttrs supportedSystems (system: f nixpkgs.legacyPackages.${system});
      mkUnici =
        pkgs:
        let
          inherit (pkgs.lib) fileset;
          pnpmDepsSrc = fileset.toSource {
            root = ./.;
            fileset = fileset.unions [
              ./package.json
              ./pnpm-lock.yaml
              ./pnpm-workspace.yaml
              ./packages/shared/package.json
              ./packages/server/package.json
              ./packages/web/package.json
              ./packages/cli/package.json
              ./packages/action/package.json
            ];
          };
          appSrc = fileset.toSource {
            root = ./.;
            fileset = fileset.unions [
              ./package.json
              ./pnpm-lock.yaml
              ./pnpm-workspace.yaml
              ./tsconfig.base.json
              ./packages/shared/package.json
              ./packages/server/package.json
              ./packages/web/package.json
              ./packages/cli/package.json
              ./packages/action/package.json
              ./packages
              ./migrations
            ];
          };
        in
        pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
          pname = "unici";
          version = "0.1.0";
          src = appSrc;

          pnpmDeps = pkgs.fetchPnpmDeps {
            inherit (finalAttrs) pname version;
            src = pnpmDepsSrc;
            fetcherVersion = 5;
            hash = "sha256-vTKD7kBkYV7E2hUKnkT+fqsu7Zb+6AsZlf855TFucKc=";
          };

          nativeBuildInputs = [
            pkgs.makeWrapper
            pkgs.nodejs_24
            pkgs.pnpm
            pkgs.pnpmConfigHook
          ];

          buildPhase = ''
            runHook preBuild

            pnpm --filter @unici/web run build

            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall

            # Reinstall only the CLI/server/shared production closure after building @unici/web
            rm -rf node_modules packages/*/node_modules
            pnpm install --offline --prod --frozen-lockfile --ignore-scripts --filter-prod @unici/cli...

            mkdir -p $out/lib/unici/packages/web $out/bin
            cp -rP package.json pnpm-workspace.yaml migrations node_modules $out/lib/unici/
            cp -rP packages/shared packages/server packages/cli $out/lib/unici/packages/
            cp -rP packages/web/package.json packages/web/dist $out/lib/unici/packages/web/

            makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/unici \
              --add-flags "$out/lib/unici/packages/cli/src/index.ts"

            runHook postInstall
          '';

          meta = {
            description = "Serverless-first Nix Meta-CI with Hydra and Tangled Spindle facades";
            homepage = "https://github.com/LiteUni/unici";
            license = pkgs.lib.licenses.mit;
            mainProgram = "unici";
            platforms = supportedSystems;
          };
        });
    in
    {
      packages = forAllSystems (pkgs: rec {
        unici = mkUnici pkgs;
        default = unici;
      });

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = "${self.packages.${pkgs.stdenv.hostPlatform.system}.default}/bin/unici";
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt-tree);

      overlays.default = final: _prev: {
        unici = mkUnici final;
      };

      nixosModules.default =
        { lib, pkgs, ... }:
        {
          imports = [ ./nix/nixos-module.nix ];
          services.unici.package = lib.mkDefault (
            pkgs.unici or self.packages.${pkgs.stdenv.hostPlatform.system}.unici
          );
        };
    };
}
