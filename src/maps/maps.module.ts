import { Module } from '@nestjs/common';
import { MapsService } from './maps.service';
import { PlacesController } from './places.controller';
import { PlacesService } from './places.service';

@Module({ controllers: [PlacesController], providers: [MapsService, PlacesService], exports: [MapsService, PlacesService] })
export class MapsModule {}
