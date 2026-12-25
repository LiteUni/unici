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
            ];
          };
          appSrc = fileset.toSource {
            root = ./.;
            fileset = fileset.unions [
              ./package.json
              ./pnpm-lock.yaml
              ./pnpm-workspace.yaml
              ./src
              ./migrations
              ./public
            ];
          };
          pnpmInstallFlags = [ "--prod" ];
        in
        pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
          pname = "unici";
          version = "0.1.0";
          src = appSrc;

          pnpmDeps = pkgs.fetchPnpmDeps {
            inherit (finalAttrs) pname version;
            src = pnpmDepsSrc;
            inherit pnpmInstallFlags;
            fetcherVersion = 5;
            hash = "sha256-1mDfzGHhKrslv9nnmAn3WMZLy+NXocEKZp/d0KVIamU=";
          };

          inherit pnpmInstallFlags;

          nativeBuildInputs = [
            pkgs.makeWrapper
            pkgs.nodejs_24
            pkgs.pnpm
            pkgs.pnpmConfigHook
          ];

          dontBuild = true;

          installPhase = ''
            runHook preInstall

            mkdir -p $out/lib/unici $out/bin
            cp -r package.json src migrations public node_modules $out/lib/unici/

            makeWrapper ${pkgs.nodejs_24}/bin/node $out/bin/unici \
              --add-flags "$out/lib/unici/src/cli/index.ts"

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
